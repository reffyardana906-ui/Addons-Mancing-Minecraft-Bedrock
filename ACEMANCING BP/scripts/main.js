import { world, system, ItemStack, ItemLockMode, Player } from "@minecraft/server";
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";

// =============================================================================
// 1. CONFIG & DATABASE
// =============================================================================

const ROD_ID = "mnp_ci:super_rod"; // ID Item Baru
const XP_PER_LEVEL = 100;

// UPGRADE SKILL
const SKILL_LEVELS = [
    { level: 1, bonus: 0, price: 0, name: "Basic" },
    { level: 2, bonus: 5, price: 500, name: "Experienced" },
    { level: 3, bonus: 10, price: 1500, name: "Expert" },
    { level: 4, bonus: 15, price: 5000, name: "Master" },
    { level: 5, bonus: 25, price: 20000, name: "Legend" }
];

const FISH_TABLE = [
    { id: "custom:fish_tuna",        name: "Tuna",          rarity: "COMMON",    price: 15,   chance: 50, fight: 5,  weight: "2.5kg", xp: 10, icon: "textures/items/fish_tuna" },
    { id: "custom:fish_sardine",     name: "Sardine",       rarity: "COMMON",    price: 10,   chance: 50, fight: 3,  weight: "0.5kg", xp: 5,  icon: "textures/items/fish_sardine" },
    { id: "custom:fish_bass",        name: "Sea Bass",      rarity: "RARE",      price: 60,   chance: 25, fight: 8,  weight: "4.0kg", xp: 25, icon: "textures/items/fish_bass" },
    { id: "custom:fish_golden_tuna", name: "Tuna Berkilau", rarity: "EPIC",      price: 300,  chance: 10, fight: 15, weight: "12.0kg", xp: 100,icon: "textures/items/fish_tuna" },
    { id: "custom:fish_ancient",     name: "Ancient Koi",   rarity: "LEGENDARY", price: 1500, chance: 2,  fight: 25, weight: "25.0kg", xp: 500,icon: "textures/items/fish_ancient" }
];

const RARITY_COLOR = { "COMMON": "§7", "RARE": "§b", "EPIC": "§d", "LEGENDARY": "§6§l" };

/* STATUS PEMAIN (playerStates):
   0: Idle / Tidak Mancing
   1: Charging (Menahan lemparan/Bar bergerak)
   2: Waiting (Bobber di air, nunggu ikan)
   3: Mini Game (Strike!)
   4: Catch UI (Dapet ikan)
*/
const playerStates = new Map(); 
const RAM_SURVIVAL_STORAGE = new Map();

// =============================================================================
// 2. HELPER FUNCTIONS
// =============================================================================

function getWorldConfig() {
    const l = world.getDynamicProperty("cfg_lobby");
    const s = world.getDynamicProperty("cfg_fish_spawn");
    const c = world.getDynamicProperty("cfg_center");
    const r = world.getDynamicProperty("cfg_radius");
    return {
        lobby: l ? JSON.parse(l) : null,
        fishSpawn: s ? JSON.parse(s) : null,
        center: c ? JSON.parse(c) : null,
        radius: r ? r : 0
    };
}

function isPlayerInZone(player) {
    const cfg = getWorldConfig();
    if (!cfg.center || cfg.radius <= 0) return false;
    const dx = player.location.x - cfg.center.x;
    const dz = player.location.z - cfg.center.z;
    return Math.sqrt(dx * dx + dz * dz) <= cfg.radius;
}

// SCOREBOARD MANAGER
function ensureObjective(id) {
    if (!world.scoreboard.getObjective(id)) {
        try { world.scoreboard.addObjective(id, id); } catch(e){}
    }
}
ensureObjective("money");
ensureObjective("xpfish");

function getScore(player, objId) {
    try {
        const obj = world.scoreboard.getObjective(objId);
        if (!obj) return 0;
        const score = obj.getScore(player);
        return score ?? 0;
    } catch (e) { return 0; }
}
function setScore(player, objId, val) {
    try {
        const obj = world.scoreboard.getObjective(objId);
        if (obj) obj.setScore(player, val);
    } catch (e) {}
}

function getMoney(player) { return getScore(player, "money"); }
function addMoney(player, amount) { setScore(player, "money", getScore(player, "money") + amount); }
function removeMoney(player, amount) {
    const current = getMoney(player);
    if (current >= amount) { setScore(player, "money", current - amount); return true; }
    return false;
}

function getXP(player) { return getScore(player, "xpfish"); }
function addXP(player, amount) {
    const oldXp = getXP(player);
    const newXp = oldXp + amount;
    setScore(player, "xpfish", newXp);
    
    const oldLvl = Math.floor(oldXp / XP_PER_LEVEL) + 1;
    const newLvl = Math.floor(newXp / XP_PER_LEVEL) + 1;
    if (newLvl > oldLvl) {
        player.sendMessage(`§a§lLEVEL UP! §rSekarang Level §e${newLvl}`);
        player.playSound("random.levelup");
    }
}

function getSkillLevel(player) { return player.getDynamicProperty("skill_level") || 1; }
function setSkillLevel(player, lvl) { player.setDynamicProperty("skill_level", lvl); }
function getSkillBonus(player) {
    const lvl = getSkillLevel(player);
    const skill = SKILL_LEVELS.find(s => s.level === lvl);
    return skill ? skill.bonus : 0;
}

// UPDATE: Perfect Cast mempengaruhi rarity
function pickRandomFish(isPerfect = false) {
    let table = JSON.parse(JSON.stringify(FISH_TABLE)); // Clone
    
    // Jika Perfect Cast, hilangkan Common atau kurangi peluangnya
    if (isPerfect) {
        table.forEach(f => {
            if (f.rarity === "RARE") f.chance *= 2;
            if (f.rarity === "EPIC") f.chance *= 3;
            if (f.rarity === "LEGENDARY") f.chance *= 5;
        });
    }

    const total = table.reduce((sum, f) => sum + f.chance, 0);
    let r = Math.random() * total;
    for (const f of table) { if (r < f.chance) return f; r -= f.chance; }
    return table[0];
}

// SYNC PROPERTY UNTUK VISUAL TALI (ATTACHABLE)
function updateRodLineProperties(player, bobberEntity, isCasting) {
    try {
        // Set status casting
        player.setProperty('custom:is_casting', isCasting);

        if (isCasting && bobberEntity && bobberEntity.isValid()) {
            const pPos = player.location;
            const bPos = bobberEntity.location;

            // Hitung delta (jarak relatif bobber dari player)
            // Attachable script logic: v.line.x = v.l.x - q.position(0) ...
            // Kita kirim posisi absolut bobber ke properti, biarkan attachable hitung relatifnya (berdasarkan script json kamu: v.l.x = query.actor_property)
            // TAPI, script attachable kamu melakukan: v.l.x = query.actor_property. 
            // Dan render logicnya: v.line.x = v.l.x - q.position(0) + ...
            // Jadi kita harus mengirim POSISI ABSOLUT BOBBER, atau POSISI RELATIF tergantung interpretasi script.
            // Berdasarkan "v.l.x = query..." dan "v.line.x = v.l.x - q.position(0)", berarti v.l adalah posisi absolut.
            
            player.setProperty('custom:bobber_x', bPos.x);
            player.setProperty('custom:bobber_y', bPos.y);
            player.setProperty('custom:bobber_z', bPos.z);
        } else {
            // Reset ke 0 jika tidak casting
            player.setProperty('custom:bobber_x', 0);
            player.setProperty('custom:bobber_y', 0);
            player.setProperty('custom:bobber_z', 0);
        }
    } catch (e) {
        // Ignored: Property might not be defined in player.json yet
    }
}

// =============================================================================
// 3. INVENTORY & ZONE LOGIC
// =============================================================================

function serializeInventory(player) {
    const inv = player.getComponent("inventory").container;
    let data = [];
    for (let i = 0; i < inv.size; i++) {
        const item = inv.getItem(i);
        if (item) data.push({ slot: i, typeId: item.typeId, amount: item.amount, nameTag: item.nameTag, lore: item.getLore() });
    }
    return JSON.stringify(data);
}

function restoreInventory(player, dataString) {
    const inv = player.getComponent("inventory").container;
    inv.clearAll();
    if (!dataString) return;
    try {
        const data = JSON.parse(dataString);
        for (const d of data) {
            try {
                const item = new ItemStack(d.typeId, d.amount);
                if (d.nameTag) item.nameTag = d.nameTag;
                if (d.lore) item.setLore(d.lore);
                if (d.typeId === ROD_ID) { item.lockMode = ItemLockMode.inventory; item.keepOnDeath = true; }
                inv.setItem(d.slot, item);
            } catch (e) {}
        }
    } catch (e) {}
}

function switchMode(player, mode) {
    if (mode === "fishing") {
        RAM_SURVIVAL_STORAGE.set(player.name, serializeInventory(player));
        const fishData = player.getDynamicProperty("fishing_inv");
        restoreInventory(player, fishData);
        player.runCommandAsync("gamemode adventure @s");
        player.addTag("fishzone");
        player.sendMessage("§e[System] Masuk Area Mancing (Adventure).");
    } 
    else if (mode === "survival") {
        resetState(player);
        const fishData = serializeInventory(player);
        player.setDynamicProperty("fishing_inv", fishData);
        
        const survData = RAM_SURVIVAL_STORAGE.get(player.name);
        restoreInventory(player, survData);
        RAM_SURVIVAL_STORAGE.delete(player.name);
        
        player.runCommandAsync("gamemode survival @s");
        player.removeTag("fishzone");
        player.onScreenDisplay.setActionBar(""); 
        player.sendMessage("§e[System] Kembali ke Survival.");
    }
}

// =============================================================================
// 4. LOOPS (MOB CLEANER & HUD & LINE SYNC)
// =============================================================================

function cleanFishingZone(dimension, center, radius) {
    if (!center || radius <= 0) return;
    const entities = dimension.getEntities({ location: center, maxDistance: radius });
    for (const ent of entities) {
        const id = ent.typeId;
        if (id === "minecraft:player" || id === "minecraft:item" || id.startsWith("custom:npc_") || id === "custom:fishing_bobber") continue;
        const typeFamily = ent.getComponent("minecraft:type_family");
        if (typeFamily && typeFamily.hasTypeFamily("fish")) continue;
        try { ent.remove(); } catch(e){}
    }
}

// LOOP UTAMA
system.runInterval(() => {
    const cfg = getWorldConfig();
    if (cfg.center && cfg.radius > 0) cleanFishingZone(world.getDimension("overworld"), cfg.center, cfg.radius);

    for (const player of world.getPlayers()) {
        const inside = isPlayerInZone(player);
        const hasTag = player.hasTag("fishzone");
        
        if (inside && !hasTag) switchMode(player, "fishing");
        else if (!inside && hasTag) switchMode(player, "survival");

        // Logic Saat Di Dalam Zona
        if (inside) {
            const state = playerStates.get(player.name) || { status: 0 };
            
            // --- SYNC VISUAL TALI ---
            // Kirim data posisi bobber ke player agar attachable bisa merender tali
            let bobberEnt = null;
            if (state.bobberId) {
                try { bobberEnt = world.getEntity(state.bobberId); } catch(e){}
            }
            // Kirim data setiap tick jika sedang status 2 (Waiting) atau 3 (Mini Game)
            updateRodLineProperties(player, bobberEnt, (state.status === 2 || state.status === 3));

            // --- FREEZE MECHANIC ---
            if (state && (state.status === 2 || state.status === 3)) {
                player.inputPermissions.movementEnabled = false;
            } else {
                if (!player.inputPermissions.movementEnabled) player.inputPermissions.movementEnabled = true;
            }

            // --- CHARGING BAR (Status 1) ---
            if (state.status === 1) {
                state.chargeValue += state.chargeDirection * 4; // Kecepatan charge
                if (state.chargeValue >= 100) { state.chargeValue = 100; state.chargeDirection = -1; }
                if (state.chargeValue <= 0) { state.chargeValue = 0; state.chargeDirection = 1; }
                
                // Visual Bar
                const bars = 20;
                const fill = Math.floor((state.chargeValue / 100) * bars);
                let barStr = "";
                for(let i=0; i<bars; i++) {
                    // Area Perfect: 85-100% (3 bar terakhir)
                    if (i >= 17) barStr += (i < fill) ? "§a|" : "§7|"; // Hijau untuk perfect
                    else barStr += (i < fill) ? "§e|" : "§8|";
                }
                player.onScreenDisplay.setActionBar(`§fPower: [${barStr}§r] §b${Math.floor(state.chargeValue)}%`);
                playerStates.set(player.name, state);
                continue;
            }

            // --- HUD ACTION BAR (Idle/Waiting) ---
            if (state.status === 3) continue; // Minigame HUD takes over
            
            if (state.status === 2) {
                player.onScreenDisplay.setActionBar("§eMenunggu ikan menggigit... (Klik Kanan: Batal)");
                continue;
            }

            const money = getMoney(player);
            const xp = getXP(player);
            const lvl = Math.floor(xp / XP_PER_LEVEL) + 1;
            const skill = getSkillLevel(player);
            player.onScreenDisplay.setActionBar(`§6Money: $${money} §f| §bLvl: ${lvl} §7(${xp} XP) §f| §aSkill: ${skill}`);
        } 
        else {
            player.onScreenDisplay.setActionBar("");
            if (!player.inputPermissions.movementEnabled) player.inputPermissions.movementEnabled = true;
            // Reset visual tali jika keluar zona
            updateRodLineProperties(player, null, false);
        }
    }
}, 1); // 1 tick interval for smoother line sync

world.afterEvents.playerSpawn.subscribe((ev) => {
    const player = ev.player;
    player.inputPermissions.movementEnabled = true;
    if (player.hasTag("fishzone")) {
        const cfg = getWorldConfig();
        if(cfg.lobby) player.teleport(cfg.lobby);
        system.runTimeout(() => { if(player.hasTag("fishzone")) switchMode(player, "survival"); }, 40);
    }
});

// =============================================================================
// 5. FISHING MECHANIC (UPDATED WITH CHARGING & NEW ITEM)
// =============================================================================

world.beforeEvents.itemUse.subscribe((event) => {
    const player = event.source;
    const item = event.itemStack;

    // GANTI KE ROD BARU
    if (item.typeId === ROD_ID && isPlayerInZone(player)) {
        event.cancel = true; 
        system.run(() => handleCustomFishing(player));
    }
});

// Anti-Break
world.beforeEvents.playerBreakBlock.subscribe((event) => {
    const item = event.itemStack;
    if (item && item.typeId === ROD_ID && isPlayerInZone(event.player)) {
        event.cancel = true;
    }
});

function handleCustomFishing(player) {
    let state = playerStates.get(player.name) || { status: 0 };

    // 1. DARI IDLE -> MULAI CHARGING
    if (state.status === 0) {
        player.playSound("random.click");
        state = { 
            status: 1, 
            chargeValue: 0, 
            chargeDirection: 1 
        };
        playerStates.set(player.name, state);
    }
    // 2. DARI CHARGING -> LEMPAR (CAST)
    else if (state.status === 1) {
        const power = state.chargeValue;
        const isPerfect = (power >= 85);
        
        // Cari air berdasarkan arah pandang
        const head = player.getHeadLocation();
        const view = player.getViewDirection();
        let spawnPos = null;
        
        // Jarak lempar berdasarkan Power (min 3 block, max 15 block)
        const throwDist = 3 + (power / 100) * 12; 
        
        // Simple Raycast Simulation
        const cx = head.x + (view.x * throwDist);
        const cy = head.y + (view.y * throwDist); // Sederhana, tanpa gravitasi kompleks
        const cz = head.z + (view.z * throwDist);
        
        // Cek apakah jatuh di air (check block bawahnya dikit)
        try {
            // Cek di ketinggian air (biasanya y=62 di overworld default, atau cari block air terdekat ke bawah)
            // Untuk simplifikasi: kita cari block air di koordinat target x,z
            const block = player.dimension.getBlock({x: cx, y: Math.floor(player.location.y), z: cz}); 
            // Kita ambil Y player sebagai referensi permukaan air (asumsi mancing di pinggir laut/danau)
            // Atau kita lakukan iterasi ke bawah
            let foundWater = false;
            let targetY = head.y;
            
            for(let i=0; i<10; i++) {
                const b = player.dimension.getBlock({x: cx, y: head.y - i, z: cz});
                if (b && (b.typeId === "minecraft:water" || b.typeId === "minecraft:flowing_water")) {
                    foundWater = true;
                    targetY = head.y - i + 0.5;
                    break;
                }
            }

            if (foundWater) {
                spawnPos = { x: cx, y: targetY, z: cz };
            }
        } catch (e) {}

        if (spawnPos) {
            startFishing(player, spawnPos, isPerfect);
        } else {
            player.sendMessage("§cAir terlalu jauh atau tidak valid!");
            resetState(player);
        }
    }
    // 3. BATALKAN SAAT MENUNGGU
    else if (state.status === 2) {
        player.sendMessage("§cDibatalkan.");
        resetState(player);
    }
    // 4. TARIK (REEL IN) SAAT MINIGAME
    else if (state.status === 3) {
        const bonus = getSkillBonus(player);
        state.tension += (15 + bonus); 
        if (state.tension > 100) state.tension = 100;
        player.playSound("random.click", { pitch: 1.5, volume: 0.5 });
        playerStates.set(player.name, state);
    }
}

function startFishing(player, spawnPos, isPerfect) {
    // Pilih ikan (bonus rarity jika perfect)
    const targetFish = pickRandomFish(isPerfect);
    
    let bobberEntity = null;
    try {
        bobberEntity = player.dimension.spawnEntity("custom:fishing_bobber", spawnPos);
    } catch (e) {}

    const msg = isPerfect ? "§a§lPERFECT CAST!" : "§7Casted.";
    player.onScreenDisplay.setActionBar(msg);
    player.playSound("random.bowhit");

    const newState = { 
        status: 2, // Waiting
        distance: 40.0, 
        tension: 30, 
        targetFish: targetFish, 
        bobberId: bobberEntity ? bobberEntity.id : null,
        isPerfect: isPerfect
    };
    
    // Waktu tunggu acak (lebih cepat jika perfect)
    let waitTime = Math.floor(Math.random() * 60) + 40;
    if (isPerfect) waitTime = Math.floor(waitTime * 0.5); // 50% lebih cepat

    newState.timeoutId = system.runTimeout(() => {
        const cur = playerStates.get(player.name);
        if(cur && cur.status === 2) triggerMiniGame(player);
    }, waitTime);

    playerStates.set(player.name, newState);
}

function triggerMiniGame(player) {
    let state = playerStates.get(player.name);
    state.status = 3; 
    
    player.playSound("random.splash");
    player.sendMessage("§e§lSTRIKE! §rTarik (Klik Kanan)!");

    state.intervalId = system.runInterval(() => {
        let cur = playerStates.get(player.name);
        if (!cur || cur.status !== 3) { if(cur?.intervalId) system.clearRun(cur.intervalId); return; }

        cur.tension -= (3 + cur.targetFish.fight / 3);
        if (cur.tension < 0) cur.tension = 0;
        
        const safeStart = 35;
        const safeEnd = 65;
        const isSafe = (cur.tension >= safeStart && cur.tension <= safeEnd);
        
        if (isSafe) {
            cur.distance -= 0.4;
            player.playSound("random.orb", { volume: 0.05, pitch: 2.0 });
        } else {
            if (cur.tension > safeEnd) {
                cur.distance += 0.2;
                player.onScreenDisplay.setActionBar("§c§l>>> TERLALU KENCANG <<<");
            } else cur.distance += 0.3;
        }

        const len = 15;
        const pct = cur.tension / 100;
        const pos = Math.floor(pct * len);
        const sIdx = Math.floor((safeStart/100)*len);
        const eIdx = Math.floor((safeEnd/100)*len);
        let bar = "";
        for(let i=0;i<len;i++) {
            if(i===pos) bar+="§e█";
            else if(i>=sIdx && i<=eIdx) bar+="§a▒";
            else bar+="§c▒";
        }
        player.onScreenDisplay.setActionBar(`[${bar}§r] §b${cur.distance.toFixed(1)}m`);

        if (cur.distance <= 0) {
            system.clearRun(cur.intervalId);
            showCatchUI(player, cur.targetFish);
        } else if (cur.tension >= 100 || cur.distance >= 60) {
            player.sendMessage("§cLEPAS!");
            player.playSound("random.break");
            system.clearRun(cur.intervalId);
            resetState(player);
        } else {
            playerStates.set(player.name, cur);
        }
    }, 2);
    playerStates.set(player.name, state);
}

function showCatchUI(player, fish) {
    const cur = playerStates.get(player.name);
    if(cur) { cur.status = 4; playerStates.set(player.name, cur); }

    const form = new ActionFormData()
        .title("HASIL TANGKAPAN")
        .body(`Ikan: ${RARITY_COLOR[fish.rarity]}${fish.name}§r\nBerat: ${fish.weight}\nHarga: $${fish.price}\nXP Reward: ${fish.xp}`)
        .button(`§aAMBIL (Keep)`, fish.icon)
        .button("§cLEPAS (Release)");

    form.show(player).then(r => {
        if (r.canceled || r.selection === 1) { 
            player.sendMessage("§eDilepas.");
        } else {
            giveFishItem(player, fish);
        }
        resetState(player);
    });
}

function giveFishItem(player, fish) {
    const item = new ItemStack(fish.id, 1);
    item.setLore([`§r${RARITY_COLOR[fish.rarity]}Rarity: ${fish.rarity}`, `§r§7Berat: ${fish.weight}`, `§r§7Harga: $${fish.price}`]);
    item.lockMode = ItemLockMode.inventory; 
    const inv = player.getComponent("inventory").container;
    if (inv.emptySlotsCount > 0) {
        inv.addItem(item);
        addXP(player, fish.xp);
        player.sendMessage(`§a+${fish.xp} XP`);
    } else player.sendMessage("§cPenuh!");
    player.playSound("random.levelup");
}

function resetState(player) {
    const cur = playerStates.get(player.name);
    if (cur) {
        if (cur.intervalId) system.clearRun(cur.intervalId);
        if (cur.timeoutId) system.clearRun(cur.timeoutId);
        
        if (cur.bobberId) {
            try {
                const ent = world.getEntity(cur.bobberId);
                if (ent) ent.remove();
            } catch(e){}
        }
    }
    
    // UNFREEZE PLAYER
    player.inputPermissions.movementEnabled = true;
    updateRodLineProperties(player, null, false); // Matikan visual tali
    
    playerStates.set(player.name, { status: 0 });
    player.onScreenDisplay.setActionBar("");
}

// =============================================================================
// 6. NPC & MENUS & AUTO FISH
// =============================================================================

function enforceNpcName(entity) {
    const nameMap = {
        "custom:npc_buyer": "§bUpgrade Skill\n(Klik)",
        "custom:npc_seller": "§aJual Ikan\n(Jual)",
        "custom:npc_teleporter": "§eKapten\n(Ke Laut)",
        "custom:npc_lobby": "§cPulang\n(Lobby)"
    };
    if (nameMap[entity.typeId]) entity.nameTag = nameMap[entity.typeId];
}

world.afterEvents.entitySpawn.subscribe((ev) => {
    if (ev.entity.typeId.startsWith("custom:npc_")) enforceNpcName(ev.entity);
});

world.afterEvents.playerInteractWithEntity.subscribe((ev) => {
    const {player, target} = ev;
    enforceNpcName(target);
    const cfg = getWorldConfig();
    
    if (target.typeId === "custom:npc_buyer") showUpgradeMenu(player);
    else if (target.typeId === "custom:npc_seller") showSell(player); // Menu Jual Baru
    else if (target.typeId === "custom:npc_teleporter") {
        if(cfg.fishSpawn) player.teleport(cfg.fishSpawn);
        else player.sendMessage("§cSpawn belum diset.");
    }
    else if (target.typeId === "custom:npc_lobby") {
        if(cfg.lobby) player.teleport(cfg.lobby);
        else player.sendMessage("§cLobby belum diset.");
    }
});

// Admin & Stick logic
world.afterEvents.itemUse.subscribe((event) => {
    if (event.itemStack.typeId === "custom:admin_star" && event.source.hasTag("admin")) showAdminMenu(event.source);
    if (event.itemStack.typeId === "minecraft:stick" && event.itemStack.nameTag === "§dAuto-Fisher Control") {
        if (event.source.hasTag("vip_auto_fish")) startAutoFishing(event.source);
    }
});

function showAdminMenu(player) {
    const p = player.location;
    const form = new ActionFormData().title("Admin Config")
        .button("Set Lobby").button("Set Spawn").button("Set Center").button("Radius 100").button("Radius 200");
    form.show(player).then(r=>{
        if(r.canceled)return;
        const loc = {x:Math.floor(p.x),y:Math.floor(p.y),z:Math.floor(p.z)};
        if(r.selection===0) { world.setDynamicProperty("cfg_lobby",JSON.stringify(loc)); player.sendMessage("Lobby Set!"); }
        else if(r.selection===1) { world.setDynamicProperty("cfg_fish_spawn",JSON.stringify(loc)); player.sendMessage("Spawn Set!"); }
        else if(r.selection===2) { world.setDynamicProperty("cfg_center",JSON.stringify(loc)); player.sendMessage("Center Set!"); }
        else if(r.selection===3) { world.setDynamicProperty("cfg_radius", 100); player.sendMessage("Radius 100!"); }
        else if(r.selection===4) { world.setDynamicProperty("cfg_radius", 200); player.sendMessage("Radius 200!"); }
    });
}

function showUpgradeMenu(player) {
    const currentLvl = getSkillLevel(player);
    const money = getMoney(player);
    const form = new ActionFormData().title(`Upgrade Skill (Lv.${currentLvl})`)
        .body(`Uang Anda: $${money}\n\nTingkatkan kekuatan tarik pancingan:`);

    SKILL_LEVELS.forEach(u => {
        let label = `${u.name} (Lv.${u.level})`;
        if (u.level <= currentLvl) label = `§8${label} [Dimiliki]`;
        else label = `${label} - $${u.price}`;
        form.button(label);
    });
    form.button("§dBeli Auto Fish ($5000)");

    form.show(player).then(res => {
        if (res.canceled) return;
        if (res.selection === SKILL_LEVELS.length) { buyAutoFish(player); return; }

        const selected = SKILL_LEVELS[res.selection];
        if (selected.level <= currentLvl) player.sendMessage("§eSudah punya.");
        else if (selected.level > currentLvl + 1) player.sendMessage("§cHarus berurutan.");
        else {
            if (removeMoney(player, selected.price)) {
                setSkillLevel(player, selected.level);
                player.sendMessage(`§aBerhasil upgrade ke ${selected.name}!`);
                player.playSound("random.levelup");
            } else player.sendMessage("§cUang tidak cukup!");
        }
    });
}

function buyAutoFish(player) {
    if (player.hasTag("vip_auto_fish")) { player.sendMessage("§eSudah punya."); return; }
    if (removeMoney(player, 5000)) {
        player.addTag("vip_auto_fish");
        const s = new ItemStack("minecraft:stick"); s.nameTag="§dAuto-Fisher Control"; s.lockMode=ItemLockMode.inventory;
        const inv = player.getComponent("inventory").container;
        if(inv.emptySlotsCount>0) inv.addItem(s);
        player.sendMessage("§aAuto Fish Dibeli!");
    } else player.sendMessage("§cUang kurang.");
}

// UPDATE: MENU JUAL PAKAI CHECKLIST
function showSell(player) {
    const inv = player.getComponent("inventory").container;
    
    // 1. Scan Inventory untuk mengelompokkan ikan
    const fishCounts = {};
    for (let i = 0; i < inv.size; i++) {
        const item = inv.getItem(i);
        if (item) {
            const f = FISH_TABLE.find(fi => fi.id === item.typeId);
            if (f) {
                if (!fishCounts[f.id]) fishCounts[f.id] = { name: f.name, count: 0, price: f.price, xp: f.xp };
                fishCounts[f.id].count += item.amount;
            }
        }
    }
    
    const availableFishIds = Object.keys(fishCounts);

    if (availableFishIds.length === 0) {
        player.sendMessage("§cTidak ada ikan untuk dijual.");
        return;
    }

    const form = new ModalFormData().title("Pilih Ikan untuk Dijual");
    
    // Tambahkan toggle untuk setiap jenis ikan
    availableFishIds.forEach(id => {
        const d = fishCounts[id];
        form.toggle(`${d.name} x${d.count} ($${d.price * d.count})`, true); // Default true (tercentang)
    });

    form.show(player).then(r => {
        if (r.canceled) return;

        let totalMoney = 0;
        let totalXp = 0;
        let soldCount = 0;

        // Proses penjualan berdasarkan toggle
        for (let i = 0; i < inv.size; i++) {
            const item = inv.getItem(i);
            if (!item) continue;
            
            // Cek apakah item ini ada di daftar yang kita buat tadi
            const indexInForm = availableFishIds.indexOf(item.typeId);
            if (indexInForm !== -1) {
                // Cek apakah toggle dinyalakan (r.formValues[index])
                if (r.formValues[indexInForm]) {
                    const f = FISH_TABLE.find(fi => fi.id === item.typeId);
                    totalMoney += f.price * item.amount;
                    totalXp += f.xp * item.amount;
                    soldCount += item.amount;
                    inv.setItem(i, null); // Hapus item
                }
            }
        }

        if (soldCount > 0) {
            addMoney(player, totalMoney);
            addXP(player, totalXp);
            player.sendMessage(`§aTerjual ${soldCount} ekor. +$${totalMoney} | +${totalXp} XP`);
            player.playSound("random.orb");
        } else {
            player.sendMessage("§eTidak ada yang dijual.");
        }
    });
}

// UPDATE: AUTO FISHING HARUS PEGANG PANCING
function startAutoFishing(player) {
    if(playerStates.get(player.name)?.autoFishId) return;
    
    // Cek pegang pancing dulu sebelum mulai
    const inv = player.getComponent("inventory").container;
    const handItem = inv.getItem(player.selectedSlotIndex);
    if (!handItem || handItem.typeId !== ROD_ID) {
        player.sendMessage("§cHarus memegang Super Rod untuk Auto Fish!");
        return;
    }

    player.sendMessage("§d[Auto] Start... (Pegang terus pancingannya)");
    
    const autoId = system.runInterval(()=>{
        // Validasi Tag & Zona
        if(!player.hasTag("vip_auto_fish") || !player.hasTag("fishzone")){ 
            stopAutoFish(player);
            return; 
        }

        // Validasi Pegang Pancing (Update)
        const currentItem = player.getComponent("inventory").container.getItem(player.selectedSlotIndex);
        if (!currentItem || currentItem.typeId !== ROD_ID) {
            player.sendMessage("§cAuto Fish berhenti (Pancingan dilepas).");
            stopAutoFish(player);
            return;
        }

        // Logic Mancing
        const f = pickRandomFish();
        const it = new ItemStack(f.id,1);
        it.setLore([`§r${RARITY_COLOR[f.rarity]}Rarity: ${f.rarity}`, `§r§7Harga: $${f.price}`]);
        it.lockMode = ItemLockMode.inventory;
        
        const inventory = player.getComponent("inventory").container;
        if(inventory.emptySlotsCount>0) inventory.addItem(it);
        addXP(player, f.xp);
        player.playSound("random.splash");
        
    }, 100); // 5 detik per ikan (lebih lambat dari manual biar fair)
    
    let state = playerStates.get(player.name) || { status: 0 };
    state.autoFishId = autoId;
    playerStates.set(player.name, state);
}

function stopAutoFish(player) {
    const s = playerStates.get(player.name);
    if(s && s.autoFishId) {
        system.clearRun(s.autoFishId);
        s.autoFishId = null;
        playerStates.set(player.name, s);
    }
}