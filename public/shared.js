// Usado por el server y por la página.
export const STATS = ['FUE', 'CON', 'AGI', 'DES', 'INT', 'SAB', 'CAR'];

// Monedas: cada una vale 100 de la anterior. El dinero se guarda en cobre.
export const COINS = [['D', 1e10], ['E', 1e8], ['Pt', 1e6], ['O', 1e4], ['P', 100], ['C', 1]];
export const money = n => COINS.map(([k, v]) => { const q = Math.floor(n / v); n -= q * v; return q ? `${q} ${k}` : ''; }).filter(Boolean).join(' ') || '0 C';
// "2 O 50 P 3" -> cobre (un número suelto cuenta como cobre)
export const parseMoney = s => [...String(s).matchAll(/(\d+(?:\.\d+)?)\s*(pt|[deopc])?/gi)]
  .reduce((t, [, q, k = 'C']) => t + Math.round(q * COINS.find(([c]) => c.toLowerCase() === k.toLowerCase())[1]), 0);

// Los 38 espacios equipables del doc "Sistema de espacios equipables".
const G = (group, type, label, n = 1) => Array.from({ length: n }, (_, i) => ({ key: n > 1 ? `${type}${i + 1}` : type, label: n > 1 ? `${label} ${i + 1}` : label, group, type }));
export const SLOTS = [
  ...G('Cabeza', 'casco', 'Casco / corona'), ...G('Cabeza', 'cara', 'Facial'),
  ...G('Cuerpo', 'armadura', 'Armadura'), ...G('Cuerpo', 'capa', 'Capa / espalda'),
  { key: 'hombro_i', label: 'Hombrera izq.', group: 'Cuerpo', type: 'hombrera' }, { key: 'hombro_d', label: 'Hombrera der.', group: 'Cuerpo', type: 'hombrera' },
  ...G('Cuerpo', 'guantes', 'Guantes'), ...G('Cuerpo', 'cinturon', 'Cinturón'), ...G('Cuerpo', 'piernas', 'Piernas'), ...G('Cuerpo', 'botas', 'Botas'),
  ...G('Joyería', 'anillo', 'Anillo', 8), ...G('Joyería', 'pulsera', 'Pulsera', 2),
  { key: 'mano1', label: 'Mano 1', group: 'Armas', type: 'mano' }, { key: 'mano2', label: 'Mano 2', group: 'Armas', type: 'mano' },
  ...G('Armas', 'pesada', 'Arma pesada'), ...G('Armas', 'secundaria', 'Escudo / secundaria'),
  ...G('Especiales', 'foco', 'Foco / grimorio'), ...G('Especiales', 'reliquia', 'Reliquia', 5), ...G('Especiales', 'talisman', 'Talismán', 5), ...G('Especiales', 'especial', 'Especial', 3),
];
export const SLOT_TYPES = {
  casco: 'Casco / corona', cara: 'Facial', armadura: 'Armadura', capa: 'Capa / espalda', hombrera: 'Hombrera', guantes: 'Guantes',
  cinturon: 'Cinturón', piernas: 'Piernas', botas: 'Botas', anillo: 'Anillo', pulsera: 'Pulsera', mano: 'Arma de una mano',
  dosmanos: 'Arma a dos manos', pesada: 'Arma pesada', secundaria: 'Escudo / secundaria', foco: 'Foco / grimorio',
  reliquia: 'Reliquia', talisman: 'Talismán', especial: 'Ítem especial',
};
// Las armas a dos manos ocupan las dos manos.
export const slotKeys = type => type === 'dosmanos' ? ['mano1', 'mano2'] : SLOTS.filter(s => s.type === type).map(s => s.key);

export const RAREZAS = ['Común', 'Raro', 'Excepcional', 'Extraordinario', 'Superior', 'Heroico', 'Reliquia', 'Maestro', 'Obra Maestra',
  'Legendario', 'Único', 'Mítico', 'Trascendente', 'Ascendente', 'Bendito', 'Pactado', 'Divino', 'Global', 'Dimensional', 'Cósmico', 'Primordial', 'Error 404'];
export const RANGOS = ['F', 'E', 'D', 'C', 'B', 'A', 'S', 'SS', 'SSS', 'EX'];
export const AMENAZA = ['hostilidad', 'fisica', 'magica', 'mental', 'biologica', 'radiologica', 'anomala', 'ambiental', 'espacial', 'temporal', 'social', 'parasitaria'];

// ---------- a quién llega una habilidad (filas) ----------
// desde: vanguardia | retaguardia | cualquiera · alcanza: vanguardia | retaguardia | ambas
// lado: enemigo | aliado | yo · objetivo: uno | fila | todos | aleatorio (cada golpe a uno al azar)
export const ROW = { vanguardia: 'front', retaguardia: 'back' };
const SYN = { ambas: 'ambas', todas: 'ambas', cualquiera: 'cualquiera', enemigos: 'enemigo', aliados: 'aliado', 'si mismo': 'yo', self: 'yo', usuario: 'yo' };
const norm = v => { const s = String(v ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim(); return SYN[s] ?? s; };
const pick = (v, list, def) => list.includes(norm(v)) ? norm(v) : def;
export function rangeOf(a) {
  const tipo = String(a.tipo ?? '');
  const far = (Number(a.alcance) || 1) >= 2 || /cur|sana/i.test(tipo); // "alcance" numérico de habilidades viejas
  return {
    desde: pick(a.desde === 'ambas' ? 'cualquiera' : a.desde, ['vanguardia', 'retaguardia', 'cualquiera'], far ? 'cualquiera' : 'vanguardia'),
    alcanza: pick(a.alcanza === 'cualquiera' ? 'ambas' : a.alcanza, ['vanguardia', 'retaguardia', 'ambas'], far ? 'ambas' : 'vanguardia'),
    lado: pick(a.lado, ['enemigo', 'aliado', 'yo'], /cur|sana/i.test(tipo) ? 'aliado' : /invoc/i.test(tipo) ? 'yo' : 'enemigo'),
    objetivo: pick(a.objetivo, ['uno', 'fila', 'todos', 'aleatorio'], 'uno'),
  };
}
// En rol no hay filas: cualquiera puede usar cualquier habilidad contra cualquiera (desde/alcanza quedan en los datos pero no cuentan).
export const canFrom = () => true;
// Objetivos válidos: todos los vivos del bando al que apunta.
export function targets(fighters, f, a, isAlive) {
  if (a.lado === 'yo') return isAlive(f) ? [f] : [];
  const side = a.lado === 'aliado' ? f.side : f.side === 'A' ? 'B' : 'A';
  return fighters.filter(x => x.side === side && isAlive(x));
}
// A quiénes afecta al elegir t: solo a t, a toda su fila o a todos los válidos.
// Sin clic de objetivo: a sí mismo, o golpes repartidos al azar.
export const autoTarget = a => a.lado === 'yo' || a.objetivo === 'aleatorio';
export const affected = (valid, t, a) => a.objetivo === 'todos' || a.objetivo === 'fila' ? valid : [t]; // "fila" de datos viejos = todos

// ---------- nombres del loot ↔ catálogo ----------
// El loot del bestiario y la ficha del objeto no siempre se escriben igual ("Pelusa" / "Pelusa de Viruta", "Libro de clase" / "Libro de Clases").
const nkey = s => String(s ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').split(/\s+/).map(w => w.replace(/s$/, '')).map(w => w.length > 4 ? w.replace(/e$/, '') : w).join(' ').trim(); // clase/clases, habilidad/habilidades
export function matchItem(items, name, creature) {
  const k = nkey(name), withC = creature && nkey(`${name} de ${creature}`);
  return items.find(i => i.nombre.toLowerCase() === String(name).toLowerCase()) ?? items.find(i => nkey(i.nombre) === k) ?? (withC ? items.find(i => nkey(i.nombre) === withC) : undefined)
    ?? items.find(i => wordsMatch(nkey(i.nombre), k));
}
// Todas las palabras del nombre más corto (2+ palabras) están en el otro, tolerando errores de dedo:
// "Pistograpadora Six" ≈ "Pistolagrapadora Six", "Collar Heptaclípso de la suerte" ≈ "Collar Heptaclípso". "Cristal Rojo" ≠ "Cristal Azul".
const STOP = new Set(['de', 'la', 'el', 'del', 'lo', 'y', 'con']);
const bigrams = w => new Set(Array.from({ length: Math.max(0, w.length - 1) }, (_, i) => w.slice(i, i + 2)));
const sameWord = (a, b) => { if (a === b) return true; if (a.length < 5 || b.length < 5) return false; const A = bigrams(a), B = bigrams(b); let n = 0; for (const x of A) if (B.has(x)) n++; return 2 * n / (A.size + B.size) >= 0.75; };
function wordsMatch(a, b) {
  const wa = a.split(' ').filter(w => !STOP.has(w)), wb = b.split(' ').filter(w => !STOP.has(w));
  const [short, long] = wa.length <= wb.length ? [wa, wb] : [wb, wa];
  return short.length >= 2 && short.every(w => long.some(x => sameWord(w, x)));
}
// "Monedas de plata" → cobre por unidad (se reparte como dinero, no como objeto)
const COIN_WORD = { cobre: 1, plata: 100, oro: 1e4, platino: 1e6, estelar: 1e8, dimensional: 1e10 };
export const coinValue = name => { const m = /^monedas?\s+de\s+(\w+)/i.exec(String(name).normalize('NFD').replace(/[̀-ͯ]/g, '')); return m ? COIN_WORD[m[1].toLowerCase()] ?? 0 : 0; };

// ---------- formatos que entiende el motor (prompts pa la IA) ----------
// Formato de efectos y estados (lo mismo que discord-import/EFECTOS.md): va en los dos prompts.
export const EFX_DOC = `
EFECTOS (opcional, en cada habilidad o ítem): "efectos": [ { "cuando": "al_golpear|al_usar|al_recibir_golpe|inicio_turno", "si": { "objetivo_tiene": "Six" | "yo_tengo": "Furia" | "prob": 25 | "vida_objetivo_bajo": 30 }, "a": "objetivo|yo", "hacer": [ ...acciones ] } ]
Acciones: { "dano": "1d6", "tipo": "fisico|magico|verdadero" } · { "curar": "2d6" } · { "curar_mana": 5 } · { "curar_energia": 5 } · { "quitar_mana": 5 } · { "quitar_energia": 5 } · { "quitar_estado": "Veneno" }
· { "estado": { "nombre": "Miedo", "turnos": 2, "por_turno": { "dano": "1d4", "curar": 0, "mana": 0, "energia": 0 }, "mods": { "DEFF": -5, "AGI": 2 }, "no_ataca": true, "pierde_turno": false, "no_magia": false, "sin_energia": false } }
Ejemplos: Miedo = "no_ataca": true · Sueño/Aturdido = "pierde_turno": true · Veneno = "por_turno": { "dano": "1d4" } · Silencio = "no_magia": true.
Habilidad tipo "efecto" = no hace daño directo, solo aplica sus efectos (buffs, debuffs, estados).
PASIVAS (siempre activas, de criaturas, ítems equipados o habilidades con "pasiva": true): "pasivas": [ { "nombre": "", "descripcion": "", "mods": { "PV": 10 }, "mult": { "PV": 3 }, "efectos": [ ... ] } ]
Lo que no quepa en este formato, escríbelo claro en "notas" para que la DM lo aplique a mano.`;
export const CREATURE_PROMPT = `Genera la criatura en este JSON exacto, sin texto extra. NO calcules vida, maná, energía ni stats derivadas: solo los 7 atributos base. Las habilidades gastan maná (mágicas) o energía (físicas).
{
  "nombre": "", "apodo": "", "tipo": "Fauna", "nivel": 1, "raza": "",
  "descripcion": "",
  "peligrosidad": 0, "clasificacion": "Inofensivo", "clasificacion_desc": "",
  "amenaza": { "hostilidad": 0, "fisica": 0, "magica": 0, "mental": 0, "biologica": 0, "radiologica": 0, "anomala": 0, "ambiental": 0, "espacial": 0, "temporal": 0, "social": 0, "parasitaria": 0 },
  "fisico": { "tamano": "", "altura": "", "longitud": "", "anchura": "", "peso": "", "apariencia": "" },
  "stats": { "FUE": 0, "CON": 0, "AGI": 0, "DES": 0, "INT": 0, "SAB": 0, "CAR": 0 },
  "crecimiento": { "FUE": 0, "CON": 0, "AGI": 0, "DES": 0, "INT": 0, "SAB": 0, "CAR": 0 },
  "habilidades": [ { "nombre": "", "tipo": "fisico|magico|cura|invocacion", "pa": 1, "mana": 0, "energia": 0, "dano_base": "1d6", "dificultad": 0, "golpes": 1, "desde": "vanguardia|retaguardia|cualquiera", "alcanza": "vanguardia|retaguardia|ambas", "lado": "enemigo|aliado|yo", "objetivo": "uno|fila|todos|aleatorio", "invoca": "", "cantidad": 1, "elemento": "", "descripcion": "" } ],
  "resistencias": [], "debilidades": [], "inmunidades": [], "efectos_especiales": [],
  "comportamiento": { "temperamento": "", "hacia_humanos": "", "hacia_criaturas": "", "inteligencia": "", "en_combate": "", "fuera_combate": "" },
  "domesticacion": { "domesticabilidad": 0, "montura": 0, "observaciones": "" },
  "habitat": { "habitat": "", "distribucion": "", "frecuencia": "", "organizacion": "", "actividad": "" },
  "loot": [ { "objeto": "", "rareza": "Común", "cantidad": 1, "probabilidad": 100 } ],
  "notas_dm": []
}
Habilidades: desde = fila desde la que se puede usar; alcanza = a qué fila llega; lado = a quién (enemigo, aliado o yo); objetivo = uno, toda la fila, todos, o aleatorio (cada golpe cae en uno al azar); golpes = cuántas veces pega; dano_base acepta dados tipo "3d4". Para invocar: tipo "invocacion", invoca = nombre exacto de una criatura del bestiario, cantidad.
crecimiento = cuánto sube cada atributo por cada nivel arriba de su nivel base (para usar la misma criatura más fuerte).
Loot: "objeto" es el nombre exacto de un ítem; para loot al azar usa "objeto": "aleatorio" y la rareza (o "tier 2" = Raro).${EFX_DOC}`;
export const ITEM_PROMPT = `Genera el ítem en este JSON exacto, sin texto extra.
"slot" es dónde se equipa: casco, cara, armadura, capa, hombrera, guantes, cinturon, piernas, botas, anillo, pulsera, mano, dosmanos, pesada, secundaria, foco, reliquia, talisman, especial, o "" si no se equipa.
Si es un arma, "dano_base" (ej. "3d4") y "coste" son su ataque; desde/alcanza/lado/objetivo dicen a quién llega.
"bonificaciones" usa FUE CON AGI DES INT SAB CAR o PV PMA PE ATKF ATKM DEFF DEFM ESQ PREF PREM INI PA PM.
"consumible" solo si se gasta al usarlo (pociones, comida): lo que restaura, y sus "habilidades" son lo que hace al usarlo en pelea; si no se gasta, null.
Habilidades: desde = fila desde la que se puede usar; alcanza = a qué fila llega; lado = a quién (enemigo, aliado o yo); objetivo = uno, toda la fila, todos, o aleatorio (cada golpe cae en uno al azar); golpes = cuántas veces pega; dano_base acepta dados tipo "3d4". Para invocar: tipo "invocacion", invoca = nombre exacto de una criatura del bestiario, cantidad.
{
  "nombre": "", "identificador": "", "descripcion": "", "tipo": "Arma", "subtipo": "Espada", "clasificacion": "Arma singular", "slot": "mano",
  "rareza": "Común", "rango": "F", "estado": "Estable", "origen": "", "obtencion": "",
  "dano_base": "", "tipo_dano": "Físico (cortante)", "critico": "Según reglas del sistema", "peso": "",
  "coste": { "pa": 1, "pm": 0, "mana": 0, "energia": 0 },
  "desde": "vanguardia", "alcanza": "vanguardia", "lado": "enemigo", "objetivo": "uno",
  "efecto_base": "", "efectos_secundarios": "", "propiedades": "",
  "bonificaciones": [ { "stat": "ATKF", "valor": 0 } ],
  "habilidades": [],
  "elemento": "", "usos": "Sin límite", "recuperacion": "No aplica",
  "consumible": null,
  "efectos": [], "pasivas": [],
  "info": [ "" ]
}${EFX_DOC}`;

// Lista de comandos del chat (página y Discord)
export const HELP_TXT = `📖 COMANDOS
🎭 Rol
!r <acción> — lo que hace tu personaje; responde el narrador (también "!rol")
(sin "!" = charla fuera de rol; el narrador no la lee)
🎒 Tu personaje
!inv — tus objetos con su #id (puedes nombrarlos así en el rol: "!r uso #12")
!ficha — vida, maná, energía, stats, estados, dónde estás
!tirar <dados> — tirada libre con tus stats, ej. !tirar 2d6+FUE · !tirar d100 + floor(AGI/10)
👥 Grupos (el narrador espera a que actúen todos los del grupo)
!grupo — ver los grupos
!grupo crear <nombre> · !grupo unir <nombre> · !grupo salir · !grupo disolver (líder o DM)
⚔ Peleas (se juegan rolando)
Cada pelea se juega en su hilo: lo que escribas ahí es tu acción (sin !r). El narrador espera a que actúen todos los que pelean y resuelve la ronda
!sobrevivir — tirada de supervivencia si caíste a 0 PV
💬 Discord
!soy <personaje> — decir quién eres (una vez)
!soy dm <clave> — la DM (el bot borra el mensaje)
👑 Solo la DM
!narra — que el narrador responda ya
!deshacer — regresa a antes de lo último (se puede repetir)
!inv <personaje> · !ficha <personaje> — ver los de otro
!grupo disolver <nombre>
/pelea <cómo empieza> — Gemini saca enemigos y nivel, eliges quiénes pelean y se abre el hilo
/ronda — resolver la ronda ya (aunque falte alguien) · /fin — terminar la pelea · /dar — dar un objeto
!pelea <cómo empieza> — igual, sin panel (el narrador arma todo)
!criatura <info del bicho> · !objeto <info> — registrarlos (el motor calcula todo)
⚔ Peleas, inventario completo y fichas: en la página`;
