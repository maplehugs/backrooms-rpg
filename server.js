import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { STATS, SLOT_TYPES, slotKeys, RANGOS, RAREZAS, AMENAZA, rangeOf, canFrom, targets, affected, autoTarget, matchItem, coinValue, money, parseMoney, EFX_DOC, CREATURE_PROMPT, ITEM_PROMPT, HELP_TXT } from './public/shared.js';

const DIR = import.meta.dirname, DATA = path.join(DIR, 'data'), UP = path.join(DATA, 'uploads');
fs.mkdirSync(UP, { recursive: true });
const PORT = +process.env.PORT || 8080, HOST = process.env.HOST || '0.0.0.0';

// Todo se guarda en data/rpg.db (SQLite): el estado del juego, cuentas, sesiones, la historia (chat), la memoria de la campaña y respaldos.
// Los .json viejos solo se leen una vez para migrarlos.
const db = new DatabaseSync(path.join(DATA, 'rpg.db'));
db.exec(`PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS sesiones (sid TEXT PRIMARY KEY, nombre TEXT NOT NULL, creada INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS mensajes (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, autor TEXT NOT NULL, tipo TEXT NOT NULL, texto TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS memoria (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, texto TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS respaldos (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, motivo TEXT, msg INTEGER, estado TEXT NOT NULL);`);
// memoria.char: NULL = memoria global de la campaña; si no, memoria de ese personaje
if (!db.prepare('PRAGMA table_info(memoria)').all().some(c => c.name === 'char')) db.exec('ALTER TABLE memoria ADD COLUMN char INTEGER');
const Q = sql => db.prepare(sql);
const kvGet = Q('SELECT v FROM kv WHERE k = ?'), kvSet = Q('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v');
const load = (k, def) => {
  const r = kvGet.get(k); if (r) return JSON.parse(r.v);
  try { const v = JSON.parse(fs.readFileSync(path.join(DATA, k), 'utf8')); kvSet.run(k, JSON.stringify(v)); return v; } catch { return def; }
};
const save = (k, obj) => kvSet.run(k, JSON.stringify(obj));

const users = load('users.json', {});
const S = load('state.json', null) ?? {
  // Del doc "Sistema de estadísticas y combate" de la DM. Editables desde la página (Reglas).
  formulas: {
    PV: '20 + 3*CON + 2*FUE', PMA: '10 + 3*INT + 2*SAB', PE: '10 + 3*AGI + 2*CON',
    ATKF: 'FUE + 0.5*DES', ATKM: 'INT + 0.5*SAB',
    DEFF: 'CON + 0.5*FUE', DEFM: 'SAB + 0.5*INT',
    ESQ: 'AGI + 0.5*DES', PREF: 'DES + 0.25*FUE', PREM: '0.5*INT + 0.5*SAB',
    INI: 'AGI + 0.25*SAB',
    PA: '4 + floor(NIVEL/10)', PM: '5 + floor(AGI/20)',
    HAB: '6', // ranuras de habilidad equipadas
  },
  // A = atacante, B = objetivo, BASE = daño base de la habilidad, DMG = daño bruto, DIF = dificultad de impacto
  rules: {
    iniciativa: 'd(100) + floor(A.INI/10)',
    golpeF: 'd(100) + floor(A.PREF/10) >= DIF',
    golpeM: 'd(100) + floor(A.PREM/10) >= DIF',
    brutoF: 'BASE + floor(A.ATKF/10)',
    brutoM: 'BASE + floor(A.ATKM/10)',
    reducF: 'max(1, DMG - floor(B.DEFF/10))',
    reducM: 'max(1, DMG - floor(B.DEFM/10))',
    esquiva: 'd(100) + floor(B.ESQ/20)',
    esquivaMeta: 'B.AGI >= A.AGI ? DMG : 2*DMG',
    huida: 'd(100) + floor(A.AGI/10) >= 60',
    rescate: 'd(100) <= 5',
    evento: 'd(100) <= 15',
  },
  bestiary: [], items: [], chars: [], rooms: [], seq: 1,
};
(function migrate(o) {
  if (Array.isArray(o)) return o.forEach(migrate);
  if (!o || typeof o !== 'object') return;
  if ('base' in o && 'tipo' in o && !('desde' in o)) { Object.assign(o, rangeOf(o)); delete o.alcance; }
  if ('base' in o && 'tipo' in o && !o.id) o.id = crypto.randomBytes(6).toString('hex');
  Object.values(o).forEach(migrate);
})(S);
for (const r of S.rooms) { if (!Array.isArray(r.pending)) r.pending = []; r.fx ??= []; r.fxSeq ??= 0; }
S.formulas.HAB ??= '6';
S.rules.huida ??= 'd(100) + floor(A.AGI/10) >= 60';
S.rules.rescate ??= 'd(100) <= 5'; // al caer, chance de que un aliado te salve (tipo Sekiro)
S.rules.evento ??= 'd(100) <= 15'; // chance de evento aleatorio en cada acción de rol (!r) // tirada para escapar de una pelea
S.recipes ??= []; // recetas de fabricación
for (const c of S.chars) c.recetas ??= [];
S.levels ??= []; // niveles de los Backrooms: nombre + imagen de fondo (las de #imagen-niveles)
for (const c of S.chars) c.abEquip ??= c.abilities.map(a => a.id);
// Sesiones en SQLite: reiniciar el server ya no saca a nadie. Duran 30 días.
db.prepare('DELETE FROM sesiones WHERE creada < ?').run(Date.now() - 30 * 864e5);
const qS = { get: Q('SELECT nombre FROM sesiones WHERE sid = ?'), set: Q('INSERT OR REPLACE INTO sesiones VALUES (?, ?, ?)'), del: Q('DELETE FROM sesiones WHERE sid = ?'), delName: Q('DELETE FROM sesiones WHERE nombre = ?') };
const sessions = { get: sid => qS.get.get(sid)?.nombre, set: (sid, n) => qS.set.run(sid, n, Date.now()), delete: sid => qS.del.run(sid), deleteName: n => qS.delName.run(n) };
S.ai ??= { prompt: '', manual: '', auto: true }; S.ai.busy = false;
S.grupos ??= []; // grupos de rol: el narrador no avanza hasta que actúen todos los del grupo
for (const r of S.rooms) r.told ??= r.status === 'loot' || r.status === 'end'; // peleas viejas: no avisarlas otra vez

// ---------- motor de fórmulas ----------
let rolls = [];
const VARS = ['A', 'B', 'DMG', 'BASE', 'DIF', 'NIVEL'];
const HELP = {
  d: n => { n = Math.max(1, Math.min(1000, Math.floor(n) || 1)); const r = 1 + crypto.randomInt(n); rolls.push(`d${n}=${r}`); return r; },
  dd: (k, n) => { k = Math.max(1, Math.min(100, Math.floor(k) || 1)); n = Math.max(1, Math.min(1000, Math.floor(n) || 1)); let t = 0; const rs = []; for (let i = 0; i < k; i++) { const r = 1 + crypto.randomInt(n); rs.push(r); t += r; } rolls.push(`${k}d${n}=${rs.join('+')}`); return t; },
  min: Math.min, max: Math.max, floor: Math.floor, round: Math.round, ceil: Math.ceil, abs: Math.abs,
};
const cache = new Map();
// Solo deja números, operadores y nombres conocidos: así una fórmula no puede ejecutar código cualquiera.
function compile(expr) {
  if (cache.has(expr)) return cache.get(expr);
  const src = expr;
  if (typeof expr === 'string') expr = expr.replace(/\b(\d*)[dD](\d+)\b/g, (m, k, n) => `dd(${k || 1},${n})`); // 3d4, d20
  const ok = new Set([...STATS, ...Object.keys(S.formulas), ...Object.keys(HELP), ...VARS]);
  if (typeof expr !== 'string' || !expr.trim() || expr.length > 300 || !/^[\w\s.+\-*/%(),<>=!&|?:]*$/.test(expr)) throw Error(`fórmula inválida: ${expr}`);
  for (const id of expr.match(/[A-Za-z_]\w*/g) ?? []) if (!ok.has(id)) throw Error(`no conozco "${id}" en: ${expr}`);
  let fn;
  try { fn = new Function('ctx', `with (ctx) { return (${expr}); }`); } catch { throw Error(`fórmula mal escrita: ${expr}`); }
  cache.set(src, fn);
  return fn;
}
function ev(expr, ctx) {
  const v = compile(expr)({ ...HELP, ...ctx });
  if (typeof v === 'boolean') return v;
  if (!Number.isFinite(v)) throw Error(`la fórmula no dio un número: ${expr}`);
  return v;
}

// ---------- helpers ----------
const fail = m => { throw Error(m); };
const num = (v, lo = -1e6, hi = 1e6) => { v = Number(v); return Math.min(hi, Math.max(lo, Number.isFinite(v) ? v : 0)); };
const int = (v, lo, hi) => Math.round(num(v, lo, hi));
const str = (v, n = 200) => String(v ?? '').slice(0, n).trim();
const arr = v => (Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : []).map(x => str(x, 300)).filter(x => x && !/^ningun[oa]?\.?$/i.test(x)).slice(0, 30);
const arrObj = v => Array.isArray(v) ? v.filter(x => x && typeof x === 'object') : [];
const T = (o, keys, n = 1000) => Object.fromEntries(keys.map(k => [k, str(o?.[k], n)]));
const IMG = /^\/uploads\/[0-9a-f]{32}\.(png|jpg|webp|gif)$/;
const STAT_KEY = /^[A-Z][A-Z0-9_]{0,9}$/;
const uid = () => crypto.randomBytes(6).toString('hex');
const rareza = v => { const s = str(v, 30), t = /^tier\s*(\d+)$/i.exec(s); return t ? RAREZAS[+t[1] - 1] ?? 'Común' : s.replace(/\s*\(\d+\)$/, '') || 'Común'; };
const tag = () => (rolls.length ? `  [${rolls.join(', ')}]` : '');
const find = (list, id, what) => list.find(x => x.id === id) ?? fail(`${what} no existe`);
const getChar = id => typeof id === 'string' && !/^\d+$/.test(id) ? S.chars.find(c => c.name.toLowerCase() === id.toLowerCase() || c.jugador.toLowerCase() === id.toLowerCase()) ?? fail(`no hay personaje "${id}"`) : find(S.chars, +id, 'ese personaje');
const getRoom = id => find(S.rooms, id, 'esa sala');
const mine = u => S.chars.find(c => c.owner === u.name);

// Personaje del jugador: sus bonos + los de lo que tiene equipado. Enemigos: solo sus stats.
const equipped = c => [...new Set(Object.values(c.equip ?? {}))].map(id => c.inv.find(i => i.uid === id)).filter(Boolean);
const bonosOf = e => e.inv ? [...e.bonos, ...equipped(e).flatMap(it => it.bonos.map(b => ({ ...b, src: it.nombre })))] : e.bonos ?? [];
const slotsOf = c => S.formulas.HAB ? Math.max(0, Math.floor(derived(c).HAB)) : Infinity;
// Si alguien no tiene con qué atacar (personaje nuevo, criatura sin habilidades), siempre puede dar un golpe: así ninguna pelea se traba.
const BASIC = { id: 'golpe-basico', name: 'Golpe', tipo: 'fisico', pa: 1, pm: 0, mana: 0, en: 0, base: '1d4', dif: 0, golpes: 1, elem: '', desc: 'Ataque básico sin armas (aparece cuando no hay otro ataque)',
  desde: 'vanguardia', alcanza: 'vanguardia', lado: 'enemigo', objetivo: 'uno', efectos: [], pasivas: [], pasiva: false };
const withBasic = list => [...list, BASIC]; // todos pueden pelear a mano limpia (y es el respaldo si no alcanza el maná o la energía)
const abilitiesOf = e => withBasic(abilitiesOf0(e));
const abilitiesOf0 = e => e.inv ? [
  ...e.abilities.filter(a => e.abEquip?.includes(a.id)), ...equipped(e).flatMap(it => [...weaponAttack(it), ...it.habilidades]),
  // objetos consumibles con habilidades (bombas, galletas mágicas...): usarlos gasta 1
  ...e.inv.filter(it => it.consumible && it.habilidades.length).flatMap(it => it.habilidades.map(h => ({ ...h, name: `${h.name} (${it.nombre})`, item: it.uid }))),
] : e.abilities;
// Pasivas activas: de la criatura, de lo equipado y de las habilidades pasivas equipadas.
const pasivasOf = e => e.inv ? [...equipped(e).flatMap(it => it.pasivas ?? []), ...e.abilities.filter(a => a.pasiva && e.abEquip?.includes(a.id)).flatMap(a => a.pasivas ?? [])] : e.pasivas ?? [];
function derived(e) {
  const pas = pasivasOf(e);
  const bon = [...bonosOf(e), ...(e.st ?? []).flatMap(x => Object.entries(x.mods ?? {}).map(([stat, val]) => ({ stat, val }))), ...pas.flatMap(p => Object.entries(p.mods ?? {}).map(([stat, val]) => ({ stat, val })))];
  const sum = k => bon.reduce((s, b) => s + (b.stat === k ? b.val : 0), 0);
  const ctx = { NIVEL: e.nivel ?? 1 };
  for (const s of STATS) ctx[s] = (e.stats?.[s] ?? 0) + sum(s);
  for (const [k, f] of Object.entries(S.formulas)) { try { ctx[k] = ev(f, ctx) + sum(k); } catch { ctx[k] = 0; } }
  if (e.mult && e.mult !== 1) for (const k of ['PV', 'PMA', 'PE']) ctx[k] = Math.floor(ctx[k] * e.mult); // criaturas con recursos +X%
  for (const p of pas) for (const [k, m] of Object.entries(p.mult ?? {})) if (k in ctx) ctx[k] = Math.floor(ctx[k] * m); // ej. Vitalidad Mimética: PV ×3
  return ctx;
}
const fill = e => { const d = derived(e); e.cur = { pv: d.PV, pma: d.PMA, pe: d.PE, pa: d.PA, pm: d.PM }; e.dead = false; e.muerte = null; };

// ---------- limpieza de lo que manda la página (o pega desde ChatGPT) ----------
// Efectos (ver discord-import/EFECTOS.md): datos, no código. Se validan aquí para que el motor nunca reciba basura.
const CUANDO = ['al_golpear', 'al_usar', 'al_recibir_golpe', 'inicio_turno'];
const fml = (v, what) => { const x = str(v, 120) || '0'; try { compile(x); } catch (e) { fail(`${what}: ${e.message}`); } return x; };
const cleanMods = m => Object.fromEntries(Object.entries(m && typeof m === 'object' ? m : {}).map(([k, v]) => [k.toUpperCase(), num(v, -1e6, 1e6)]).filter(([k]) => STAT_KEY.test(k)).slice(0, 20));
function cleanEstado(e) {
  const pt = e.por_turno ?? {};
  return { nombre: str(e.nombre, 40) || 'Estado', turnos: int(e.turnos ?? 1, 1, 99),
    por_turno: { dano: fml(pt.dano ?? 0, 'daño por turno'), curar: fml(pt.curar ?? 0, 'cura por turno'), mana: int(pt.mana, -1e6, 1e6), energia: int(pt.energia, -1e6, 1e6) },
    mods: cleanMods(e.mods), pierde_turno: !!e.pierde_turno, no_ataca: !!e.no_ataca, no_magia: !!e.no_magia, sin_energia: !!e.sin_energia, acumula: !!e.acumula };
}
function cleanAccion(x) {
  if (x.dano != null) return { dano: fml(x.dano, 'daño'), tipo: ['fisico', 'magico', 'verdadero'].includes(x.tipo) ? x.tipo : 'verdadero', elemento: str(x.elemento, 30).toLowerCase() };
  if (x.curar != null) return { curar: fml(x.curar, 'cura') };
  for (const k of ['curar_mana', 'curar_energia', 'quitar_mana', 'quitar_energia']) if (x[k] != null) return { [k]: int(x[k], 0, 1e6) };
  if (x.estado) return { estado: cleanEstado(x.estado) };
  if (x.quitar_estado) return { quitar_estado: str(x.quitar_estado, 40) };
  return null;
}
const cleanEfectos = v => arrObj(v).slice(0, 12).map(e => {
  const si = e.si && typeof e.si === 'object' ? e.si : {};
  return { cuando: CUANDO.includes(e.cuando) ? e.cuando : 'al_golpear', a: e.a === 'yo' ? 'yo' : 'objetivo',
    si: { ...(si.objetivo_tiene ? { objetivo_tiene: str(si.objetivo_tiene, 40) } : {}), ...(si.yo_tengo ? { yo_tengo: str(si.yo_tengo, 40) } : {}),
      ...(si.prob != null ? { prob: num(si.prob, 0, 100) } : {}), ...(si.vida_objetivo_bajo != null ? { vida_objetivo_bajo: num(si.vida_objetivo_bajo, 0, 100) } : {}) },
    hacer: arrObj(e.hacer).slice(0, 8).map(cleanAccion).filter(Boolean) };
}).filter(e => e.hacer.length);
const cleanPasivas = v => arrObj(v).slice(0, 10).map(p => ({ nombre: str(p.nombre, 60), desc: str(p.desc ?? p.descripcion, 500), mods: cleanMods(p.mods), mult: cleanMods(p.mult), efectos: cleanEfectos(p.efectos) }));
const cleanReceta = (i, old) => ({ id: old?.id ?? S.seq++, nombre: str(i.nombre, 80) || str(i.resultado?.objeto, 80) || 'Receta', notas: str(i.notas, 1000),
  ingredientes: arrObj(i.ingredientes).slice(0, 12).map(x => ({ objeto: str(x.objeto, 80), cant: int(x.cant ?? 1, 1, 9999) })).filter(x => x.objeto),
  resultado: { objeto: str(i.resultado?.objeto, 80), cant: int(i.resultado?.cant ?? 1, 1, 9999) } });
function cleanAbility(a) {
  const t = String(a.tipo ?? '');
  const ab = {
    id: /^[0-9a-f]{12}$/.test(a.id) ? a.id : uid(), name: str(a.name ?? a.nombre, 60) || 'Habilidad',
    tipo: ['fisico', 'magico', 'cura', 'invocacion', 'efecto'].includes(t) ? t : /m[aá]gic/i.test(t) ? 'magico' : /cur|sana/i.test(t) ? 'cura' : /invoc/i.test(t) ? 'invocacion' : /efect|apoyo|buff/i.test(t) ? 'efecto' : 'fisico',
    invoca: str(a.invoca, 60), cantidad: int(a.cantidad ?? 1, 1, 10),
    pa: int(a.pa ?? 1, 0, 20), pm: int(a.pm, 0, 50), mana: int(a.mana, 0, 1e6), en: int(a.en ?? a.energia, 0, 1e6),
    ...rangeOf(a), golpes: int(a.golpes ?? 1, 1, 50), base: str(a.base ?? a.dano_base ?? a['daño_base'] ?? 0, 300) || '0',
    dif: int(a.dif ?? a.dificultad, 0, 1000), elem: str(a.elem ?? a.elemento, 30).toLowerCase(), desc: str(a.desc ?? a.descripcion, 2000),
    efectos: cleanEfectos(a.efectos), pasiva: !!a.pasiva, pasivas: cleanPasivas(a.pasivas), notas: str(a.notas, 2000), rareza: str(a.rareza, 30), rango: str(a.rango, 4),
  };
  try { compile(ab.base); } catch (e) { fail(`${ab.name}: ${e.message}`); }
  return ab;
}
const cleanBonos = v => arrObj(v).slice(0, 100).map(b => ({ src: str(b.src, 60), stat: str(b.stat, 10).toUpperCase(), val: num(b.val ?? b.valor) })).filter(b => STAT_KEY.test(b.stat));

function cleanCreature(i, old) {
  return {
    id: old?.id ?? S.seq++, img: IMG.test(i.img) ? i.img : old?.img ?? '',
    nombre: str(i.nombre ?? i.name, 60) || 'Sin nombre', apodo: str(i.apodo, 80), tipo: str(i.tipo, 40) || 'Fauna',
    nivel: int(i.nivel ?? 1, 0, 9999), raza: str(i.raza, 60), descripcion: str(i.descripcion, 3000),
    peligrosidad: Math.round(num(i.peligrosidad, 0, 100) * 10) / 10, recursos_mult: num(i.recursos_mult ?? i._recursos_mult ?? 1, 0.1, 10) /* "Recursos (+30%)" = 1.3 */,
    clasificacion: str(i.clasificacion, 60), clasificacion_desc: str(i.clasificacion_desc, 300),
    amenaza: Object.fromEntries(AMENAZA.map(k => [k, int(i.amenaza?.[k], 0, 10)])),
    fisico: T(i.fisico, ['tamano', 'altura', 'longitud', 'anchura', 'peso', 'apariencia']),
    stats: Object.fromEntries(STATS.map(s => [s, num(i.stats?.[s], 0, 99999)])),
    crecimiento: Object.fromEntries(STATS.map(s => [s, num(i.crecimiento?.[s], 0, 9999)])), // cuánto sube cada stat por nivel
    habilidades: arrObj(i.habilidades).slice(0, 30).map(cleanAbility),
    resistencias: arr(i.resistencias), debilidades: arr(i.debilidades), inmunidades: arr(i.inmunidades), efectos_especiales: arr(i.efectos_especiales),
    comportamiento: T(i.comportamiento, ['temperamento', 'hacia_humanos', 'hacia_criaturas', 'inteligencia', 'en_combate', 'fuera_combate']),
    domesticacion: { domesticabilidad: int(i.domesticacion?.domesticabilidad, 0, 10), montura: int(i.domesticacion?.montura, 0, 10), observaciones: str(i.domesticacion?.observaciones, 1000) },
    habitat: T(i.habitat, ['habitat', 'distribucion', 'frecuencia', 'organizacion', 'actividad']),
    loot: arrObj(i.loot).slice(0, 30).map(l => ({
      objeto: str(l.objeto ?? l.obj, 80), rareza: rareza(/^tier/i.test(l.objeto) ? l.objeto : l.rareza),
      cantidad: int(String(l.cantidad ?? l.cant ?? 1).match(/\d+/)?.[0] ?? 1, 1, 9999), probabilidad: num(String(l.probabilidad ?? l.prob ?? 100).replace(',', '.').match(/[\d.]+/)?.[0] ?? 100, 0, 100),
      // "1 – 20": se tira cuántos caen al soltarlo
      ...(/(\d+)\s*[–-]\s*(\d+)/.test(String(l.cantidad)) ? { max: int(String(l.cantidad).match(/(\d+)\s*[–-]\s*(\d+)/)[2], 1, 9999) } : l.max ? { max: int(l.max, 1, 9999) } : {}),
    })).filter(l => l.objeto),
    notas_dm: arr(i.notas_dm), dadosEsq: int(i.dadosEsq ?? 1, 1, 10), pasivas: cleanPasivas(i.pasivas),
  };
}
function cleanItem(i, old) {
  const c = i.consumible && typeof i.consumible === 'object' ? i.consumible : null, k = i.coste ?? {};
  const it = {
    id: old?.id ?? S.seq++, img: IMG.test(i.img) ? i.img : old?.img ?? '',
    nombre: str(i.nombre ?? i.name, 80) || 'Objeto', descripcion: str(i.descripcion, 3000), tipo: str(i.tipo, 60), subtipo: str(i.subtipo, 60),
    clasificacion: str(i.clasificacion, 80), identificador: str(i.identificador, 40),
    slot: Object.hasOwn(SLOT_TYPES, i.slot) ? i.slot : '', rareza: rareza(i.rareza), rango: RANGOS.includes(i.rango) ? i.rango : '',
    estado: str(i.estado, 60), origen: str(i.origen ?? i.procedencia, 1000), obtencion: str(i.obtencion, 300),
    dano_base: str(i.dano_base ?? i['daño_base'], 60), tipo_dano: str(i.tipo_dano ?? i['tipo_daño'], 60), critico: str(i.critico, 200), peso: str(i.peso, 60),
    coste: { pa: int(k.pa ?? 1, 0, 20), pm: int(k.pm, 0, 50), mana: int(k.mana, 0, 1e6), energia: int(k.energia, 0, 1e6) }, ...rangeOf(i),
    efecto_base: str(i.efecto_base ?? i.efecto_principal, 2000), efectos_secundarios: str(i.efectos_secundarios, 2000), propiedades: str(i.propiedades, 1000),
    bonos: cleanBonos(i.bonificaciones ?? i.bonos), habilidades: arrObj(i.habilidades).slice(0, 10).map(cleanAbility), elemento: str(i.elemento, 40),
    usos: str(i.usos, 100), recuperacion: str(i.recuperacion, 200), info: Array.isArray(i.info) ? arr(i.info) : arr([i.info]),
    consumible: c && { pv: int(c.pv, 0, 1e9), mana: int(c.mana, 0, 1e9), energia: int(c.energia, 0, 1e9) },
    efectos: cleanEfectos(i.efectos), pasivas: cleanPasivas(i.pasivas),
  };
  if (it.dano_base) try { compile(it.dano_base); } catch (e) { fail(`daño base: ${e.message}`); }
  it.identificador ||= it.id ? `IU-${it.rareza.slice(0, 3).toUpperCase()}-${String(it.id).padStart(4, '0')}` : '';
  return it;
}
// Un arma con daño base da su propio ataque al equiparla.
const weaponAttack = it => it.dano_base ? [{
  name: `Atacar con ${it.nombre}`, tipo: /m[aá]gic/i.test(it.tipo_dano) ? 'magico' : 'fisico', pa: it.coste.pa, pm: it.coste.pm, mana: it.coste.mana, en: it.coste.energia,
  base: it.dano_base, dif: 0, elem: it.elemento.toLowerCase(), desc: it.tipo_dano, desde: it.desde, alcanza: it.alcanza, lado: it.lado, objetivo: it.objetivo,
  efectos: it.efectos ?? [], golpes: 1,
}] : [];
function cleanChar(i, old) {
  const c = {
    id: old?.id ?? S.seq++, owner: Object.hasOwn(users, i.owner) ? i.owner : '',
    name: str(i.name, 40) || 'Sin nombre', jugador: str(i.jugador, 40), img: IMG.test(i.img) ? i.img : old?.img ?? '',
    color: /^#[0-9a-f]{6}$/i.test(i.color) ? i.color : '#4fc3f7',
    ...Object.fromEntries(['raza', 'clases', 'raiz', 'faccion'].map(k => [k, str(i[k], 200)])),
    lugar: str(i.lugar ?? old?.lugar, 200), nivelId: i.nivelId ?? old?.nivelId ?? null, tiempo: i.tiempo ?? old?.tiempo ?? { dia: 1, hora: 8 }, // dónde está (lo mueve el narrador); nivelId = fondo
    ...Object.fromEntries(['desc', 'rasgos', 'estados', 'secuelas', 'aliados', 'notas'].map(k => [k, str(i[k], 5000)])),
    res: str(i.res), deb: str(i.deb), inm: str(i.inm),
    nivel: int(i.nivel, 0, 9999), xp: int(i.xp, 0, 1e12), xpMax: int(i.xpMax, 0, 1e12), dinero: int(i.dinero, 0, 1e15),
    dadosEsq: int(i.dadosEsq ?? 1, 1, 10), stats: Object.fromEntries(STATS.map(s => [s, num(i.stats?.[s], 0, 99999)])),
    bonos: cleanBonos(i.bonos), abilities: arrObj(i.abilities).slice(0, 30).map(cleanAbility),
    inv: old?.inv ?? [], equip: old?.equip ?? {}, muerte: old?.muerte ?? null, notif: old?.notif ?? '', recetas: old?.recetas ?? [], st: old?.st ?? [],
  };
  // habilidades equipadas: las que ya tenía (si siguen existiendo); un personaje nuevo arranca con las primeras
  c.abEquip = old ? old.abEquip.filter(id => c.abilities.some(a => a.id === id)) : c.abilities.slice(0, slotsOf(c)).map(a => a.id);
  if (!old) return fill(c), c;
  c.cur = { pv: num(i.cur?.pv, 0, 1e9), pma: num(i.cur?.pma, 0, 1e9), pe: num(i.cur?.pe, 0, 1e9), pa: old.cur.pa, pm: old.cur.pm };
  c.dead = c.cur.pv <= 0;
  if (!c.dead) c.muerte = null; else if (!c.muerte) c.muerte = { intentos: 0 };
  return c;
}

// ---------- inventario ----------
function addInv(c, item, cant) {
  const same = !item.slot && c.inv.find(x => x.id === item.id && x.nombre === item.nombre);
  if (same) same.cant += cant; else c.inv.push({ ...structuredClone(item), uid: uid(), cant });
}
const invItem = (c, id) => c.inv.find(i => i.uid === id) ?? fail('no tiene ese objeto');
const inActiveFight = c => S.rooms.some(r => r.status === 'combat' && r.fighters.some(f => f.charId === c.id));
function dropFromInv(c, it, n = 1) {
  it.cant -= n;
  if (it.cant > 0) return;
  c.inv.splice(c.inv.indexOf(it), 1);
  for (const [k, v] of Object.entries(c.equip)) if (v === it.uid) delete c.equip[k];
}
const owns = (u, c) => u.dm || c.owner === u.name || fail('ese no es tu personaje');

// ---------- peleas por filas ----------
// Un luchador es un personaje (charId) o un enemigo con su propia copia (e).
const ent = f => f.charId ? S.chars.find(c => c.id === f.charId) : f.e;
const alive = f => { const e = ent(f); return !!e && !e.dead; };
const fighter = (r, fid) => r.fighters.find(f => f.fid === fid) ?? fail('ese luchador no está en la sala');
const current = r => r.status === 'combat' ? r.fighters.find(f => f.fid === r.order[r.turn]) : null;
const rlog = (r, m) => { r.log.push(m); if (r.log.length > 300) r.log.shift(); };
const fx = (r, e) => { r.fx.push({ id: ++r.fxSeq, ...e }); if (r.fx.length > 40) r.fx.shift(); };
function control(u, r, f) {
  if (r.status !== 'combat') fail('la pelea no ha empezado');
  if (current(r) !== f) fail('no es su turno');
  if (u.dm) return;
  if (!ent(f).owner || ent(f).owner !== u.name) fail('ese no es tu personaje');
}
// Copia de una criatura del bestiario lista para pelear (enemigo o invocación).
function spawn(cr, name, extra = {}) {
  const e = { creature: cr.id, name, img: cr.img, nivel: cr.nivel, stats: cr.stats, bonos: [], abilities: cr.habilidades,
    res: cr.resistencias.join(', '), deb: cr.debilidades.join(', '), inm: cr.inmunidades.join(', '), loot: cr.loot, dadosEsq: cr.dadosEsq, mult: cr.recursos_mult ?? 1, pasivas: cr.pasivas ?? [], st: [], ...extra };
  fill(e);
  return e;
}
const noPending = r => { if (r.pending.length) fail(`falta que ${ent(fighter(r, r.pending[0].tgt)).name} decida si esquiva`); };

// Cada ronda se vuelve a tirar la velocidad (como Pokémon: el más rápido pega primero).
function newRound(r) {
  r.round++;
  rolls = [];
  const live = r.fighters.filter(alive);
  const ini = new Map(live.map(f => [f.fid, num(ev(S.rules.iniciativa, { A: derived(ent(f)) })) + Math.random() / 1000]));
  live.sort((a, b) => ini.get(b.fid) - ini.get(a.fid));
  r.order = live.map(f => f.fid);
  r.turn = -1;
  for (const f of live) { const e = ent(f), d = derived(e); e.cur.pa = d.PA; e.cur.pm = d.PM; }
  fx(r, { t: 'round', n: r.round });
  rlog(r, `Ronda ${r.round}. Velocidad: ${live.map(f => `${ent(f).name} ${Math.floor(ini.get(f.fid))}`).join(', ')}${tag()}`);
}
function advance(r) {
  for (let guard = 0; guard < 500; guard++) {
    if (++r.turn >= r.order.length) { newRound(r); r.turn = 0; }
    const f = r.fighters.find(x => x.fid === r.order[r.turn]);
    if (f && alive(f)) {
      if ((ent(f).st ?? []).length || pasivasOf(ent(f)).some(p => p.efectos.length)) { if (tickStates(r, f)) { checkEnd(r); if (r.status !== 'combat') return; continue; } }
      fx(r, { t: 'turn', to: f.fid }); return rlog(r, `Turno de ${ent(f).name}`);
    }
  }
}
function rollLoot(r) {
  r.loot = [];
  for (const f of r.fighters.filter(f => f.side === 'B')) for (let l of f.e.loot ?? []) {
    if (crypto.randomInt(10000) >= l.probabilidad * 100) continue;
    l = { ...l, cantidad: l.max > l.cantidad ? l.cantidad + crypto.randomInt(l.max - l.cantidad + 1) : l.cantidad };
    const coin = coinValue(l.objeto); // las monedas se reparten entre todos, sin votar
    if (coin) { r.loot.push({ uid: uid(), money: coin * l.cantidad, item: { nombre: l.objeto, rareza: 'Común' }, cant: l.cantidad, votes: [], prob: l.probabilidad }); continue; }
    const cname = S.bestiary.find(c => c.id === f.e.creature)?.nombre;
    const pool = /^(aleatori|random|tier)/i.test(l.objeto) && S.items.filter(i => i.rareza === l.rareza);
    const item = pool ? (pool.length ? pool[crypto.randomInt(pool.length)] : cleanItem({ nombre: `Objeto ${l.rareza} (por crear)`, rareza: l.rareza }, { id: 0 }))
      : matchItem(S.items, l.objeto, cname) ?? cleanItem({ nombre: l.objeto, rareza: l.rareza }, { id: 0 });
    r.loot.push({ uid: uid(), item, cant: l.cantidad, votes: [], prob: l.probabilidad }); // prob: para que la página haga épico un drop rarísimo
  }
}
// Después de cada golpe: ¿ya ganó o perdió algún bando?
function clearStates(r) { for (const f of r.fighters) { const e = ent(f); if (e) e.st = []; } }
function checkEnd(r) {
  const sideAlive = s => r.fighters.some(f => f.side === s && alive(f));
  if (!sideAlive('B') || !sideAlive('A')) clearStates(r);
  if (!sideAlive('B')) {
    r.status = 'loot'; r.pending = []; rollLoot(r); fx(r, { t: 'victory' });
    rlog(r, `¡Victoria! ${r.loot.length ? `Botín: ${r.loot.map(l => `${l.item.nombre} x${l.cant}`).join(', ')}. Voten qué quiere cada quien` : 'No soltaron nada'}`);
  } else if (!sideAlive('A')) {
    r.status = 'end'; r.pending = []; fx(r, { t: 'defeat' });
    rlog(r, 'Derrota: todo el grupo cayó');
  }
}
function hurt(r, f, dmg, raw) {
  const e = ent(f);
  e.cur.pv = Math.max(0, e.cur.pv - dmg);
  fx(r, { t: 'hit', to: f.fid, v: dmg, raw, big: dmg >= derived(e).PV * 0.25 });
  if (e.cur.pv > 0) return '';
  if (f.charId) { const s = rescue(e, r.fighters.filter(x => x.side === f.side && x !== f && x.charId && alive(x)).map(ent)); if (s) { fx(r, { t: 'heal', to: f.fid, v: 1 }); return `. ${s}`; } }
  e.dead = true;
  fx(r, { t: 'down', to: f.fid });
  if (f.charId) { e.muerte = { intentos: 0 }; return `. ${e.name} cae: le tocan tiradas de supervivencia`; }
  return `. ${e.name} cae`;
}
// Tipo Sekiro: al caer, una chance bajita (regla "rescate") de que un aliado vivo lo salve con 1 PV.
function rescue(e, allies) {
  if (!allies.length) return '';
  let ok; try { ok = ev(S.rules.rescate, { A: derived(e) }); } catch { return ''; }
  if (!ok) return '';
  const a = allies[crypto.randomInt(allies.length)];
  e.cur.pv = 1; e.dead = false; e.muerte = null;
  return `✦ ¡Ayuda inesperada! ${a.name} salva a ${e.name} en el último momento (queda con 1 PV)`;
}
// ---------- efectos y estados ----------
function onHit(r, p, t) {
  const af = r.fighters.find(f => f.fid === p.atk), parts = [];
  if (af) parts.push(...runEfectos(r, p.ef, 'al_golpear', af, t), ...runEfectos(r, pasivasOf(ent(af)).flatMap(x => x.efectos), 'al_golpear', af, t));
  if (af && !ent(t).dead) parts.push(...runEfectos(r, pasivasOf(ent(t)).flatMap(x => x.efectos), 'al_recibir_golpe', t, af));
  if (parts.length) rlog(r, parts.join(' · '));
}
const hasSt = (e, n) => (e.st ?? []).some(x => x.nombre.toLowerCase() === String(n).toLowerCase());
const flag = (e, k) => (e.st ?? []).find(x => x[k]);
// Por qué un estado no deja usar esta habilidad ('' = puede)
function blocked(e, a) {
  const m = a.lado === 'enemigo' && a.tipo !== 'invocacion' && flag(e, 'no_ataca'); if (m) return `Tiene ${m.nombre}: no puede atacar`;
  const n = a.tipo === 'magico' && flag(e, 'no_magia'); if (n) return `Tiene ${n.nombre}: no puede usar magia`;
  const s = a.en > 0 && flag(e, 'sin_energia'); if (s) return `Tiene ${s.nombre}: no puede gastar energía`;
  return '';
}
function giveSt(r, f, est, from) {
  const e = ent(f); e.st ??= [];
  const old = e.st.find(x => x.nombre.toLowerCase() === est.nombre.toLowerCase());
  if (old && !est.acumula) Object.assign(old, structuredClone(est)); else e.st.push(structuredClone(est));
  fx(r, { t: 'status', to: f.fid, name: est.nombre });
  return `${e.name} queda con ${est.nombre} (${est.turnos} turno${est.turnos > 1 ? 's' : ''})`;
}
// Ejecuta los efectos de una lista que correspondan a `cuando`. src y tgt son luchadores. Devuelve frases para el registro.
function runEfectos(r, list, cuando, src, tgt) {
  const out = [];
  for (const ef of list ?? []) {
    if (ef.cuando !== cuando) continue;
    const se = ent(src), te = tgt && ent(tgt);
    if (ef.si.objetivo_tiene && !(te && hasSt(te, ef.si.objetivo_tiene))) continue;
    if (ef.si.yo_tengo && !hasSt(se, ef.si.yo_tengo)) continue;
    if (ef.si.vida_objetivo_bajo != null && !(te && te.cur.pv / Math.max(1, derived(te).PV) * 100 < ef.si.vida_objetivo_bajo)) continue;
    if (ef.si.prob != null && crypto.randomInt(10000) >= ef.si.prob * 100) continue;
    const who = ef.a === 'yo' ? src : tgt;
    if (!who) continue;
    const w = ent(who);
    if (w.dead) continue;
    const A = derived(se), B = derived(w);
    for (const x of ef.hacer) {
      if (x.dano != null) {
        let d = Math.max(0, Math.floor(ev(x.dano, { A, B })));
        if (x.tipo !== 'verdadero') d = Math.max(0, Math.floor(ev(S.rules[x.tipo === 'magico' ? 'reducM' : 'reducF'], { A, B, DMG: d })));
        out.push(`${w.name} recibe ${d} de daño ${x.tipo}${x.elemento ? ` (${x.elemento})` : ''}${hurt(r, who, d, x.tipo === 'verdadero')}`);
      } else if (x.curar != null) {
        const h = Math.max(0, Math.floor(ev(x.curar, { A, B }))); w.cur.pv = Math.min(B.PV, w.cur.pv + h); fx(r, { t: 'heal', to: who.fid, v: h }); out.push(`${w.name} +${h} PV`);
      } else if (x.curar_mana != null) { w.cur.pma = Math.min(B.PMA, w.cur.pma + x.curar_mana); out.push(`${w.name} +${x.curar_mana} maná`); }
      else if (x.curar_energia != null) { w.cur.pe = Math.min(B.PE, w.cur.pe + x.curar_energia); out.push(`${w.name} +${x.curar_energia} energía`); }
      else if (x.quitar_mana != null) { w.cur.pma = Math.max(0, w.cur.pma - x.quitar_mana); out.push(`${w.name} −${x.quitar_mana} maná`); }
      else if (x.quitar_energia != null) { w.cur.pe = Math.max(0, w.cur.pe - x.quitar_energia); out.push(`${w.name} −${x.quitar_energia} energía`); }
      else if (x.estado) out.push(giveSt(r, who, x.estado, src));
      else if (x.quitar_estado) { const n = (w.st ?? []).length; w.st = (w.st ?? []).filter(s => s.nombre.toLowerCase() !== x.quitar_estado.toLowerCase()); if (w.st.length < n) out.push(`${w.name} ya no tiene ${x.quitar_estado}`); }
    }
  }
  return out;
}
// Al empezar su turno: los estados hacen lo suyo (veneno, regeneración…), bajan un turno y se quitan al acabar.
// Devuelve true si el estado le hace perder el turno (sueño, aturdido).
function tickStates(r, f) {
  const e = ent(f), A = derived(e), parts = [];
  rolls = [];
  let skip = null;
  for (const x of e.st ?? []) {
    const pt = x.por_turno ?? {};
    const d = Math.max(0, Math.floor(ev(pt.dano || '0', { A, B: A }))), h = Math.max(0, Math.floor(ev(pt.curar || '0', { A, B: A })));
    if (d) parts.push(`${x.nombre}: −${d} PV${hurt(r, f, d, true)}`);
    if (h) { e.cur.pv = Math.min(A.PV, e.cur.pv + h); fx(r, { t: 'heal', to: f.fid, v: h }); parts.push(`${x.nombre}: +${h} PV`); }
    if (pt.mana) e.cur.pma = Math.max(0, Math.min(A.PMA, e.cur.pma + pt.mana));
    if (pt.energia) e.cur.pe = Math.max(0, Math.min(A.PE, e.cur.pe + pt.energia));
    if (x.pierde_turno) skip = x.nombre;
    x.turnos--;
  }
  const gone = (e.st ?? []).filter(x => x.turnos <= 0).map(x => x.nombre);
  e.st = (e.st ?? []).filter(x => x.turnos > 0);
  parts.push(...runEfectos(r, pasivasOf(e).flatMap(p => p.efectos), 'inicio_turno', f, f));
  if (gone.length) parts.push(`${e.name} ya no tiene ${gone.join(', ')}`);
  if (parts.length) rlog(r, `${e.name}: ${parts.join(' · ')}${tag()}`);
  if (skip && !e.dead) { rlog(r, `${e.name} pierde el turno (${skip})`); fx(r, { t: 'status', to: f.fid, name: `${skip}: pierde el turno` }); }
  return !!skip || e.dead;
}

function join(r, c, row) {
  if (r.status !== 'lobby') fail('la pelea ya empezó');
  if (r.fighters.some(f => f.charId === c.id)) fail('ya está en la sala');
  r.fighters.push({ fid: uid(), side: 'A', row: row === 'back' ? 'back' : 'front', charId: c.id });
}

// ---------- IA de enemigos (la DM la prende por sala) ----------
const AI = { name: 'IA', dm: true }, aiTimers = new Map();
// Mejor habilidad usable: cura si un aliado está bajo, si no la que más daño estima, al objetivo con menos vida.
function aiPlan(r, f) {
  const e = ent(f), hp = x => ent(x).cur.pv / Math.max(1, derived(ent(x)).PV);
  let best = null;
  abilitiesOf(e).forEach((a, i) => {
    if (a.pasiva || blocked(e, a) || !canFrom(a, f) || e.cur.pa < a.pa || e.cur.pm < a.pm || e.cur.pma < a.mana || e.cur.pe < a.en) return;
    const valid = targets(r.fighters, f, a, alive);
    if (!valid.length) return;
    let t, score;
    if (a.tipo === 'cura') { t = valid.filter(x => hp(x) < 0.6).sort((x, y) => hp(x) - hp(y))[0]; score = 1000; }
    else { t = [...valid].sort((x, y) => ent(x).cur.pv - ent(y).cur.pv)[0]; try { score = ev(a.base, { A: derived(e), B: derived(ent(t)) }) * affected(valid, t, a).length; } catch { score = 1; } }
    if (t && (!best || score > best.score)) best = { ab: i, target: t.fid, score };
  });
  return best;
}
// Esquiva si el daño esperado esquivando es menor que recibirlo con defensa.
function aiDodge(r, p) {
  const t = fighter(r, p.tgt), A = derived(ent(r.fighters.find(f => f.fid === p.atk) ?? t)), B = derived(ent(t));
  const meta = ev(S.rules.esquivaMeta, { A, B, DMG: p.bruto }), one = Math.min(1, Math.max(0, (100 - (meta - Math.floor(B.ESQ / 20))) / 100));
  const pDodge = 1 - (1 - one) ** ent(t).dadosEsq;
  return (1 - pDodge) * p.bruto < p.final;
}
function aiStep(id) {
  aiTimers.delete(id);
  const r = S.rooms.find(x => x.id === id);
  if (!r?.ia || r.status !== 'combat') return;
  const p = r.pending[0], cf = current(r);
  try {
    if (p) { if (fighter(r, p.tgt).side !== 'B') return; ACT.react(AI, { room: id, esquivar: aiDodge(r, p) }); }
    else if (!cf || cf.side !== 'B') return;
    else {
      const plan = aiPlan(r, cf), e = ent(cf);
      if (plan) ACT.use(AI, { room: id, ...plan });
      else if (cf.row === 'back' && e.cur.pm >= 1 && abilitiesOf(e).some(a => a.desde === 'vanguardia')) ACT.row(AI, { room: id, fid: cf.fid });
      else ACT.endTurn(AI, { room: id });
    }
  } catch (err) { rlog(r, `IA: ${err.message}`); try { if (!r.pending.length) advance(r); } catch {} }
  broadcast();
}
function scheduleAI() {
  for (const r of S.rooms) if (r.ia && r.status === 'combat' && !aiTimers.has(r.id)) {
    const p = r.pending[0], cf = current(r);
    if (p ? fighter(r, p.tgt).side === 'B' : cf?.side === 'B') aiTimers.set(r.id, setTimeout(aiStep, 1100, r.id)); // pausa para que se vean las animaciones
  }
}

// ---------- acciones ----------
const FIGHT_MOVES = new Set(['use', 'react', 'endTurn', 'flee', 'useItem', 'next']);
const DM_ONLY = new Set(['saveCreature', 'delCreature', 'saveItem', 'delItem', 'giveItem', 'takeItem', 'saveChar', 'delChar', 'restore', 'saveRules', 'giveMoney',
  'createRoom', 'delRoom', 'addEnemy', 'addPlayer', 'kick', 'start', 'next', 'finish', 'closeLoot', 'toggleIA', 'autoReact', 'saveLevel', 'delLevel', 'setRoomLevel', 'resetPass', 'saveRecipe', 'delRecipe', 'teachRecipe', 'forgetRecipe', 'narrar', 'aiConfig', 'memAdd', 'memDel', 'deshacer', 'borrarChat']);
const ACT = {
  saveCreature(u, { data, img, id }) {
    const old = id ? find(S.bestiary, id, 'esa criatura') : null;
    const c = cleanCreature({ ...data, img }, old);
    if (old) S.bestiary[S.bestiary.indexOf(old)] = c; else S.bestiary.push(c);
    return { id: c.id };
  },
  delCreature(u, { id }) { S.bestiary.splice(S.bestiary.indexOf(find(S.bestiary, id, 'esa criatura')), 1); },
  saveItem(u, { data, img, id }) {
    const old = id ? find(S.items, id, 'ese objeto') : null;
    const it = cleanItem({ ...data, img }, old);
    if (old) S.items[S.items.indexOf(old)] = it; else S.items.push(it);
    for (const c of S.chars) for (const [n, x] of c.inv.entries())
      if (x.id === it.id || (!x.id && x.nombre.toLowerCase() === it.nombre.toLowerCase())) c.inv[n] = { ...structuredClone(it), uid: x.uid, cant: x.cant };
    return { id: it.id };
  },
  delItem(u, { id }) { S.items.splice(S.items.indexOf(find(S.items, id, 'ese objeto')), 1); },
  giveItem(u, { charId, itemId, cant }) {
    const c = getChar(charId), n = int(cant ?? 1, 1, 9999);
    const it = typeof itemId === 'string' && !/^\d+$/.test(itemId) ? matchItem(S.items, itemId) ?? fail(`no hay objeto "${itemId}" en el catálogo`) : find(S.items, +itemId, 'ese objeto');
    addInv(c, it, n);
    c.notif = `Recibiste ${it.nombre} x${n}`;
  },
  giveMoney(u, { charId, cant }) { const c = getChar(charId), n = parseMoney(cant); c.dinero = Math.max(0, c.dinero + (/^\s*-/.test(cant) ? -n : n)); c.notif = `${/^\s*-/.test(cant) ? 'Perdiste' : 'Recibiste'} ${money(n)}`; },
  takeItem(u, { charId, uid: id }) { const c = getChar(charId); dropFromInv(c, invItem(c, id), Infinity); },
  equip(u, { charId, uid: id, slot }) {
    const c = getChar(charId); owns(u, c);
    if (inActiveFight(c)) fail('no se puede cambiar el equipo en plena pelea');
    const it = invItem(c, id);
    if (!it.slot) fail('eso no se equipa');
    if (Object.values(c.equip).includes(it.uid)) fail('ya está equipado');
    const keys = slotKeys(it.slot);
    if (it.slot === 'dosmanos') {
      if (keys.some(k => c.equip[k])) fail('libera las dos manos primero');
      for (const k of keys) c.equip[k] = it.uid;
      return;
    }
    const k = slot && keys.includes(slot) ? slot : keys.find(k => !c.equip[k]) ?? fail(`no tienes espacio libre de ${SLOT_TYPES[it.slot].toLowerCase()}`);
    if (c.equip[k]) ACT.unequip(u, { charId, slot: k });
    c.equip[k] = it.uid;
  },
  unequip(u, { charId, slot }) {
    const c = getChar(charId); owns(u, c);
    if (inActiveFight(c)) fail('no se puede cambiar el equipo en plena pelea');
    const id = c.equip[slot] ?? fail('ahí no hay nada');
    for (const [k, v] of Object.entries(c.equip)) if (v === id) delete c.equip[k];
  },
  // grimorio: equipar/quitar habilidades (fuera de pelea, nunca se borran)
  equipAb(u, { charId, id }) {
    const c = getChar(charId); owns(u, c);
    if (inActiveFight(c)) fail('no se puede cambiar en plena pelea');
    if (!c.abilities.some(a => a.id === id)) fail('no conoce esa habilidad');
    if (c.abEquip.includes(id)) return;
    if (c.abEquip.length >= slotsOf(c)) fail(`ya tiene sus ${slotsOf(c)} ranuras llenas`);
    c.abEquip.push(id);
  },
  unequipAb(u, { charId, id }) {
    const c = getChar(charId); owns(u, c);
    if (inActiveFight(c)) fail('no se puede cambiar en plena pelea');
    c.abEquip = c.abEquip.filter(x => x !== id);
  },
  useItem(u, { charId, uid: id }) {
    const c = getChar(charId); owns(u, c);
    const it = invItem(c, id), k = it.consumible ?? fail('eso no se puede consumir');
    if (c.dead) fail(`${c.name} está fuera de combate`);
    const r = S.rooms.find(r => r.status === 'combat' && r.fighters.some(f => f.charId === c.id));
    if (r) { // en pelea: en tu turno y cuesta 1 PA
      control(u, r, r.fighters.find(f => f.charId === c.id)); noPending(r);
      if (c.cur.pa < 1) fail('consumir un objeto cuesta 1 PA');
      c.cur.pa -= 1;
    }
    const d = derived(c);
    c.cur.pv = Math.min(d.PV, c.cur.pv + k.pv); c.cur.pma = Math.min(d.PMA, c.cur.pma + k.mana); c.cur.pe = Math.min(d.PE, c.cur.pe + k.energia);
    dropFromInv(c, it);
    if (r) fx(r, { t: 'heal', to: r.fighters.find(f => f.charId === c.id).fid, v: k.pv });
    if (r) rlog(r, `${c.name} usa ${it.nombre}${k.pv ? ` +${k.pv} PV` : ''}${k.mana ? ` +${k.mana} maná` : ''}${k.energia ? ` +${k.energia} energía` : ''}`);
  },

  saveChar(u, { char }) {
    const old = char?.id ? getChar(char.id) : null, c = cleanChar(char ?? {}, old);
    if (old) S.chars[S.chars.indexOf(old)] = c; else S.chars.push(c);
    return { id: c.id };
  },
  delChar(u, { id }) {
    const c = getChar(id);
    if (S.rooms.some(r => r.fighters.some(f => f.charId === id))) fail('sácalo de las salas primero');
    S.chars.splice(S.chars.indexOf(c), 1);
  },
  restore(u, { id }) { fill(getChar(id)); },
  resetPass(u, { id }) {
    const c = getChar(id);
    if (c.owner && Object.hasOwn(users, c.owner)) { delete users[c.owner]; save('users.json', users); sessions.deleteName(c.owner); }
    c.owner = '';
    db.prepare('DELETE FROM discord WHERE char = ?').run(c.id); // también lo suelta de la cuenta de Discord
  },
  // Hasta 5 intentos de d100: 90, 80, 70, 60, 50. Cada fallo deja una secuela; el 5.º fallo es muerte definitiva.
  sobrevivir(u, { id }) {
    const c = getChar(id); owns(u, c);
    const m = c.muerte ?? fail('no está agonizando');
    if (m.intentos >= 5) fail('ya murió definitivamente');
    const need = 90 - 10 * m.intentos;
    rolls = [];
    const r = HELP.d(100), room = S.rooms.find(x => x.status !== 'end' && x.fighters.some(f => f.charId === id));
    let msg;
    if (r >= need) {
      c.muerte = null; c.dead = false; c.cur.pv = Math.max(1, c.cur.pv);
      msg = `${c.name} sobrevive (${r} ≥ ${need})`;
    } else {
      m.intentos++;
      c.secuelas = `${c.secuelas}\nSecuela ${m.intentos}: (la DM decide cuál)`.trim();
      msg = m.intentos >= 5 ? `${c.name} saca ${r} y muere definitivamente` : `${c.name} saca ${r} (necesitaba ${need}): secuela permanente #${m.intentos}`;
    }
    c.notif = msg;
    if (room) rlog(room, msg);
  },
  saveRules(u, { formulas, rules }) {
    const okKey = k => STAT_KEY.test(k) && !STATS.includes(k) && !VARS.includes(k);
    const f = Object.fromEntries(Object.entries(formulas ?? {}).map(([k, v]) => [k, str(v, 300)]));
    for (const k of Object.keys(f)) if (!okKey(k)) fail(`nombre inválido: ${k} (MAYÚSCULAS, sin repetir stats)`);
    for (const k of ['PV', 'PMA', 'PE', 'PA', 'PM']) if (!f[k]) fail(`falta la fórmula ${k}`);
    for (const k of Object.keys(S.rules)) if (!rules?.[k]) fail(`falta la regla ${k}`);
    const prev = S.formulas;
    S.formulas = f; cache.clear();
    try { for (const e of [...Object.values(f), ...Object.keys(S.rules).map(k => str(rules[k], 300))]) compile(e); }
    catch (e) { S.formulas = prev; cache.clear(); throw e; }
    S.rules = Object.fromEntries(Object.keys(S.rules).map(k => [k, str(rules[k], 300)]));
  },

  // --- salas de pelea ---
  saveLevel(u, { id, nombre, img }) {
    const old = id ? find(S.levels, id, 'ese nivel') : null;
    if (!IMG.test(img ?? old?.img)) fail('falta la imagen del nivel');
    const l = { ...old, id: old?.id ?? S.seq++, nombre: str(nombre, 60) || 'Nivel', img: IMG.test(img) ? img : old.img };
    if (old) S.levels[S.levels.indexOf(old)] = l; else S.levels.push(l);
    return { id: l.id };
  },
  delLevel(u, { id }) { S.levels.splice(S.levels.indexOf(find(S.levels, id, 'ese nivel')), 1); for (const r of S.rooms) if (r.level === id) r.level = null; },
  setRoomLevel(u, { room, level }) { getRoom(room).level = level ? find(S.levels, level, 'ese nivel').id : null; },
  createRoom(u, { name, level }) {
    const r = { id: S.seq++, name: str(name, 60) || 'Pelea', level: S.levels.some(l => l.id === level) ? level : null, status: 'lobby', fighters: [], round: 0, order: [], turn: -1, pending: [], log: [], loot: [], fx: [], fxSeq: 0 };
    S.rooms.push(r);
    return { id: r.id };
  },
  delRoom(u, { room }) { S.rooms.splice(S.rooms.indexOf(getRoom(room)), 1); },
  addEnemy(u, { room, creature, n, row, nivel }) {
    const r = getRoom(room), cr = find(S.bestiary, creature, 'esa criatura'), k = int(n ?? 1, 1, 20);
    // misma criatura a otro nivel: stats base + crecimiento × niveles de diferencia
    const lvl = nivel ? int(nivel, 0, 9999) : cr.nivel, up = lvl - cr.nivel;
    const stats = Object.fromEntries(STATS.map(s => [s, Math.max(1, cr.stats[s] + (cr.crecimiento?.[s] ?? 0) * up)]));
    if (r.status === 'loot' || r.status === 'end') fail('esa pelea ya terminó');
    for (let i = 0; i < k; i++) {
      const same = r.fighters.filter(f => f.e?.creature === cr.id).length;
      const e = spawn(cr, `${same || k > 1 ? `${cr.nombre} ${same + 1}` : cr.nombre}${up ? ` Nv ${lvl}` : ''}`, { nivel: lvl, stats });
      r.fighters.push({ fid: uid(), side: 'B', row: row === 'back' ? 'back' : 'front', e });
      if (r.status === 'combat') r.order.push(r.fighters.at(-1).fid);
    }
  },
  addPlayer(u, { room, charId, row }) { join(getRoom(room), getChar(charId), row); },
  join(u, { room, row }) { join(getRoom(room), mine(u) ?? fail('todavía no tienes personaje'), row); },
  kick(u, { room, fid }) {
    const r = getRoom(room), f = fighter(r, fid);
    if (r.status === 'combat') fail('no en plena pelea');
    r.fighters.splice(r.fighters.indexOf(f), 1);
  },
  leave(u, { room }) {
    const r = getRoom(room), f = r.fighters.find(f => f.charId === mine(u)?.id) ?? fail('no estás en esa sala');
    if (r.status === 'combat') fail('no puedes salir en plena pelea');
    r.fighters.splice(r.fighters.indexOf(f), 1);
  },
  // Cambiar de fila: libre antes de empezar, 1 PM en tu turno.
  row(u, { room, fid }) {
    const r = getRoom(room), f = fighter(r, fid), e = ent(f);
    if (r.status === 'lobby') { if (!u.dm && e.owner !== u.name) fail('ese no es tu personaje'); }
    else {
      control(u, r, f); noPending(r);
      if (e.cur.pm < 1) fail('cambiar de fila cuesta 1 PM');
      e.cur.pm -= 1;
    }
    f.row = f.row === 'front' ? 'back' : 'front';
    if (r.status === 'combat') fx(r, { t: 'row', to: f.fid });
    if (r.status === 'combat') rlog(r, `${e.name} pasa a la ${f.row === 'front' ? 'vanguardia' : 'retaguardia'}`);
  },
  start(u, { room }) {
    const r = getRoom(room);
    if (r.status !== 'lobby') fail('ya empezó');
    if (!r.fighters.some(f => f.side === 'A' && alive(f)) || !r.fighters.some(f => f.side === 'B' && alive(f))) fail('faltan jugadores o enemigos');
    r.status = 'combat'; r.round = 0;
    rlog(r, '¡Empieza la pelea!');
    const lv = S.levels.find(l => l.id === r.level); // el nivel afecta a todos los que pelean ahí (oscuridad, gravedad rara...)
    if (lv?.estados?.length) {
      for (const f of r.fighters) { const e = ent(f); e.st = (e.st ?? []).filter(x => !lv.estados.some(y => y.nombre === x.nombre)); e.st.push(...lv.estados.map(x => ({ ...structuredClone(x), turnos: 99 }))); }
      rlog(r, `${lv.nombre}: ${lv.estados.map(x => x.nombre).join(', ')} afecta a todos`);
    }
    newRound(r); advance(r);
  },
  next(u, { room }) { const r = getRoom(room); if (r.status !== 'combat') fail('no hay pelea'); noPending(r); advance(r); },
  endTurn(u, { room }) { const r = getRoom(room), f = current(r) ?? fail('no hay pelea'); control(u, r, f); noPending(r); advance(r); },
  finish(u, { room }) {
    const r = getRoom(room);
    if (r.status !== 'combat') fail('no hay pelea');
    r.pending = []; r.status = 'loot'; rollLoot(r); fx(r, { t: 'victory' }); clearStates(r);
    rlog(r, `La DM termina la pelea. ${r.loot.length ? `Botín: ${r.loot.map(l => `${l.item.nombre} x${l.cant}`).join(', ')}` : 'Sin botín'}`);
  },
  use(u, { room, ab, target }) {
    const r = getRoom(room), f = current(r) ?? fail('no hay pelea');
    control(u, r, f); noPending(r);
    const c = ent(f), a = abilitiesOf(c)[ab] ?? fail('esa habilidad no existe');
    if (!canFrom(a, f)) fail(`${a.name} solo se usa desde la ${a.desde}`);
    if (a.pasiva) fail(`${a.name} es pasiva: funciona sola`);
    { const b = blocked(c, a); if (b) fail(b); }
    if (a.tipo === 'invocacion') {
      const cr = S.bestiary.find(x => x.nombre.toLowerCase() === a.invoca.toLowerCase()) ?? fail(`"${a.invoca || '?'}" no está en el bestiario: la DM tiene que crearlo`);
      if (r.fighters.length + a.cantidad > 40) fail('ya no caben más en la pelea');
      c.cur.pa -= a.pa; c.cur.pm -= a.pm; c.cur.pma -= a.mana; c.cur.pe -= a.en;
      if (a.item) dropFromInv(c, invItem(c, a.item));
      const news = Array.from({ length: a.cantidad }, () => ({ fid: uid(), side: f.side, row: f.row, e: spawn(cr, `${cr.nombre} de ${c.name}`, { owner: c.owner ?? '', summoner: f.fid }) }));
      r.fighters.push(...news); r.order.push(...news.map(x => x.fid));
      fx(r, { t: 'summon', to: news.map(x => x.fid) });
      return rlog(r, `${c.name} usa ${a.name}: invoca ${a.cantidad > 1 ? `${a.cantidad}× ` : ''}${cr.nombre}`);
    }
    const valid = targets(r.fighters, f, a, alive);
    if (!valid.length) fail(`${a.name} no tiene a quién llegar`);
    const t = autoTarget(a) ? valid[0] : fighter(r, target);
    if (!valid.includes(t)) fail(`${a.name} no llega a ${ent(t).name}`);
    if (c.cur.pa < a.pa) fail('no te alcanzan los PA');
    if (c.cur.pm < a.pm) fail('no te alcanzan los PM');
    if (c.cur.pma < a.mana) fail('no te alcanza el maná');
    if (c.cur.pe < a.en) fail('no te alcanza la energía');
    // cada golpe va al objetivo elegido (o su fila / todos), o a uno al azar si el objetivo es aleatorio
    const hit = Array.from({ length: a.golpes ?? 1 }, () => a.objetivo === 'aleatorio' ? [valid[crypto.randomInt(valid.length)]] : affected(valid, t, a)).flat();
    const A = derived(c), F = a.tipo === 'magico' ? 'M' : 'F';
    rolls = [];
    // calcular todo antes de tocar el estado, por si una fórmula falla
    const res = hit.map(x => {
      const tg = ent(x), B = derived(tg);
      if (a.tipo === 'cura') return { x, heal: Math.max(0, Math.floor(ev(a.base, { A, B }))), max: B.PV };
      if (a.tipo === 'efecto') return { x, efecto: true };
      if (a.dif > 0 && !ev(S.rules['golpe' + F], { A, B, DIF: a.dif })) return { x, miss: true };
      let bruto = Math.max(0, Math.floor(ev(S.rules['bruto' + F], { A, B, BASE: ev(a.base, { A, B }) })));
      let final = Math.max(0, Math.floor(ev(S.rules['reduc' + F], { A, B, DMG: bruto }))), nota = '';
      const e = a.elem, has = s => String(s ?? '').toLowerCase().split(',').map(y => y.trim()).includes(e);
      if (e && has(tg.inm)) { bruto = final = 0; nota = ' (inmune)'; }
      else if (e && has(tg.res)) { bruto = Math.floor(bruto / 2); final = Math.floor(final / 2); nota = ' (resiste)'; }
      else if (e && has(tg.deb)) { bruto *= 2; final *= 2; nota = ' (débil!)'; }
      return { x, bruto, final, nota };
    });
    c.cur.pa -= a.pa; c.cur.pm -= a.pm; c.cur.pma -= a.mana; c.cur.pe -= a.en;
    if (a.item) dropFromInv(c, invItem(c, a.item));
    fx(r, { t: 'attack', from: f.fid, to: [...new Set(hit.map(x => x.fid))], kind: a.tipo, elem: a.elem });
    const tipo = a.elem || (F === 'F' ? 'físico' : 'mágico'), parts = [];
    for (const o of res) {
      const tg = ent(o.x);
      if (o.efecto) { parts.push(...runEfectos(r, a.efectos, 'al_usar', f, o.x), ...runEfectos(r, a.efectos, 'al_golpear', f, o.x)); continue; }
      parts.push(...runEfectos(r, a.efectos, 'al_usar', f, o.x));
      if (o.heal != null) { tg.cur.pv = Math.min(o.max, tg.cur.pv + o.heal); fx(r, { t: 'heal', to: o.x.fid, v: o.heal }); parts.push(`${tg.name} +${o.heal} PV`); }
      else if (o.miss) { fx(r, { t: 'miss', to: o.x.fid }); parts.push(`${tg.name}: falla (dificultad ${a.dif})`); }
      else {
        // cada objetivo decide si esquiva (d100 contra el daño bruto) o recibe el daño menos su defensa
        r.pending.push({ atk: f.fid, tgt: o.x.fid, ab: a.name, bruto: o.bruto, final: o.final, tipo, ef: a.efectos ?? [] });
        parts.push(`${tg.name}: ${o.bruto} de daño bruto ${tipo}${o.nota} (${o.final} tras defensa)`);
      }
    }
    const how = a.objetivo === 'aleatorio' ? ` (${hit.length} golpes al azar)` : a.objetivo === 'todos' ? ' (a todos)' : a.objetivo === 'fila' ? ' (a toda la fila)' : (a.golpes ?? 1) > 1 ? ` (${a.golpes} golpes)` : '';
    rlog(r, `${c.name} usa ${a.name}${how}: ${parts.join(' · ')}${tag()}`);
    checkEnd(r);
  },
  react(u, { room, esquivar }) {
    const r = getRoom(room), p = r.pending[0] ?? fail('no hay ataque pendiente'), t = fighter(r, p.tgt), tg = ent(t);
    if (!u.dm && (!tg.owner || tg.owner !== u.name)) fail('eso lo decide quien recibe el ataque');
    const at = ent(r.fighters.find(f => f.fid === p.atk) ?? t);
    r.pending.shift();
    rolls = [];
    if (tg.dead) rlog(r, `${tg.name} ya había caído`);
    else if (!esquivar) { rlog(r, `${tg.name} recibe ${p.final} de daño${hurt(r, t, p.final)}`); onHit(r, p, t); }
    else {
      const A = derived(at), B = derived(tg);
      let best = 0;
      for (let i = 0; i < tg.dadosEsq; i++) best = Math.max(best, ev(S.rules.esquiva, { A, B }));
      const meta = ev(S.rules.esquivaMeta, { A, B, DMG: p.bruto });
      if (best > meta) { fx(r, { t: 'dodge', to: t.fid }); rlog(r, `${tg.name} esquiva (${best} > ${meta})${tag()}`); }
      else { rlog(r, `${tg.name} no logra esquivar (${best}, necesitaba más de ${meta}) y recibe ${p.bruto} sin defensa${hurt(r, t, p.bruto, true)}${tag()}`); onHit(r, p, t); }
    }
    checkEnd(r);
    if (r.status === 'combat' && !r.pending.length && !alive(current(r))) advance(r);
  },
  // Huir: tirada (regla "huida"). Si sale, deja la pelea; si no, pierde el turno.
  flee(u, { room }) {
    const r = getRoom(room), f = current(r) ?? fail('no hay pelea');
    control(u, r, f); noPending(r);
    const e = ent(f);
    rolls = [];
    if (ev(S.rules.huida, { A: derived(e) })) {
      r.fighters.splice(r.fighters.indexOf(f), 1); r.order = r.order.filter(x => x !== f.fid); r.turn--;
      e.st = [];
      fx(r, { t: 'flee', name: e.name });
      rlog(r, `${e.name} logra huir${tag()}`);
      if (!r.fighters.some(x => x.side === 'A' && alive(x))) { r.status = 'end'; r.pending = []; clearStates(r); return rlog(r, 'El grupo escapó de la pelea'); }
    } else rlog(r, `${e.name} intenta huir y no lo logra${tag()}`);
    advance(r);
  },
  vote(u, { room, item }) {
    const r = getRoom(room), c = mine(u) ?? fail('no tienes personaje');
    if (r.status !== 'loot') fail('no hay botín que votar');
    if (!r.fighters.some(f => f.charId === c.id)) fail('no estuviste en esa pelea');
    const l = r.loot.find(l => l.uid === item) ?? fail('ese objeto no está en el botín');
    l.votes = l.votes.includes(c.id) ? l.votes.filter(v => v !== c.id) : [...l.votes, c.id];
  },
  // Cada objeto va a quien lo quiso; si lo quiso más de uno, se sortea entre ellos.
  closeLoot(u, { room }) {
    const r = getRoom(room);
    if (r.status !== 'loot') fail('no hay botín');
    for (const l of r.loot) {
      if (l.money) {
        const party = r.fighters.filter(f => f.charId).map(f => S.chars.find(c => c.id === f.charId)).filter(Boolean), each = Math.floor(l.money / Math.max(1, party.length));
        for (const c of party) c.dinero += each;
        rlog(r, `${l.item.nombre} x${l.cant} → ${money(each)} para cada uno`);
        continue;
      }
      const voters = l.votes.map(id => S.chars.find(c => c.id === id)).filter(Boolean);
      if (!voters.length && r.rol) voters.push(...r.fighters.filter(f => f.charId).map(f => S.chars.find(c => c.id === f.charId)).filter(Boolean)); // en rol no se vota: se sortea
      if (!voters.length) { rlog(r, `Nadie quiso ${l.item.nombre}`); continue; }
      const w = voters[crypto.randomInt(voters.length)];
      addInv(w, l.item, l.cant);
      w.notif = `Te tocó ${l.item.nombre} x${l.cant}`;
      rlog(r, `${l.item.nombre} x${l.cant} → ${w.name}${voters.length > 1 ? ` (sorteo entre ${voters.map(v => v.name).join(', ')})` : ''}`);
    }
    r.loot = []; r.status = 'end';
  },
  autoReact(u, { room }) {
    const r = getRoom(room);
    while (r.status === 'combat' && r.pending[0] && fighter(r, r.pending[0].tgt).side === 'B') ACT.react(u, { room, esquivar: aiDodge(r, r.pending[0]) });
  },
  saveRecipe(u, { receta, id }) {
    const old = id ? find(S.recipes, id, 'esa receta') : null, x = cleanReceta(receta ?? {}, old);
    if (!x.ingredientes.length || !x.resultado.objeto) fail('la receta necesita ingredientes y resultado');
    if (old) S.recipes[S.recipes.indexOf(old)] = x; else S.recipes.push(x);
    return { id: x.id };
  },
  delRecipe(u, { id }) { S.recipes.splice(S.recipes.indexOf(find(S.recipes, id, 'esa receta')), 1); for (const c of S.chars) c.recetas = c.recetas.filter(x => x !== id); },
  teachRecipe(u, { charId, id }) { const c = getChar(charId), x = typeof id === 'string' && !/^\d+$/.test(id) ? S.recipes.find(r => r.nombre.toLowerCase() === id.toLowerCase()) ?? fail(`no hay receta "${id}"`) : find(S.recipes, +id, 'esa receta'); if (!c.recetas.includes(x.id)) c.recetas.push(x.id); c.notif = `Aprendiste la receta: ${x.nombre}`; },
  forgetRecipe(u, { charId, id }) { const c = getChar(charId); c.recetas = c.recetas.filter(x => x !== id); },
  // Fabricar: necesita conocer la receta y tener los ingredientes; los gasta y da el resultado.
  craft(u, { charId, id }) {
    const c = getChar(charId); owns(u, c);
    if (inActiveFight(c)) fail('no se puede fabricar en plena pelea');
    const x = find(S.recipes, id, 'esa receta');
    if (!u.dm && !c.recetas.includes(x.id)) fail('no conoces esa receta');
    const have = need => { let n = 0; for (const it of c.inv) if (matchItem([it], need.objeto)) n += it.cant; return n; };
    for (const g of x.ingredientes) if (have(g) < g.cant) fail(`te falta ${g.objeto} (${have(g)}/${g.cant})`);
    for (const g of x.ingredientes) { let left = g.cant; for (const it of [...c.inv]) { if (!left) break; if (!matchItem([it], g.objeto)) continue; const k = Math.min(left, it.cant); dropFromInv(c, it, k); left -= k; } }
    const res = matchItem(S.items, x.resultado.objeto) ?? cleanItem({ nombre: x.resultado.objeto }, { id: 0 });
    addInv(c, res, x.resultado.cant);
    c.notif = `Fabricaste ${res.nombre} x${x.resultado.cant}`;
  },
  // Chat: "!r acción" = en rol (responde el narrador); "!inv", "!ficha", "!tirar 2d6", "!ayuda"; lo demás es charla fuera de rol.
  say(u, { texto }) { chat(u.dm ? 'DM' : mine(u)?.name ?? u.name, mine(u), u.dm, texto); },
};
// Lo mismo desde la página y desde Discord (from = 'dc' para no repetirlo de vuelta en Discord).
function chat(who, c, isDm, texto, from = '') {
  {
    const t = str(texto, 2000); if (!t) fail('escribe algo');
    const u = { dm: isDm }, [, cmd = '', rest = ''] = /^!(\w+)\s*([\s\S]*)$/.exec(t) ?? [];
    if (!cmd) return void post(who, 'ooc', t, from);
    const k = cmd.toLowerCase(), pick = () => (rest.trim() && u.dm ? charT(rest.trim()) : c) ?? fail('no tienes personaje'); // la DM puede ver el de cualquiera: !inv Dranx
    if (k === 'r' || k === 'rol') {
      if (!rest.trim()) fail('escribe la acción: !r abro la puerta');
      post(who, 'jugador', rest.trim(), from);
      rolls = [];
      if (!u.dm && !(c && inActiveFight(c)) && ev(S.rules.evento, { A: c ? derived(c) : {} })) post('Sistema', 'evento', `Evento aleatorio: ${randomEvent()}. Intégralo en la narración de forma natural.`);
      if (S.ai.auto) waitTurn(isDm ? null : c); return;
    }
    if (k === 'inv' || k === 'inventario') { const x = pick();
      return void post('Sistema', 'sistema', `🎒 ${x.name} (${money(x.dinero)}): ${x.inv.map(i => `[#${i.id}] ${i.nombre} x${i.cant}${Object.values(x.equip).includes(i.uid) ? ' (equipado)' : ''}`).join(' · ') || 'vacío'}`); }
    if (k === 'ficha') { const x = pick(), d = derived(x);
      return void post('Sistema', 'sistema', `📜 ${x.name} · ${x.raza || 'sin raza'} · nivel ${x.nivel} (XP ${x.xp}/${x.xpMax}) · PV ${x.cur.pv}/${d.PV} · Maná ${x.cur.pma}/${d.PMA} · Energía ${x.cur.pe}/${d.PE} · ${STATS.map(k2 => `${k2} ${d[k2]}`).join(' ')}${x.st?.length ? ` · estados: ${x.st.map(e => `${e.nombre}(${e.turnos})`).join(', ')}` : ''} · 📍 ${x.lugar || '¿?'}`); }
    if (k === 'tirar' || k === 'dados') { rolls = []; const total = ev(rest.trim() || 'd100', c ? derived(c) : {});
      return void post('Sistema', 'dados', `${who} tira ${rest.trim() || 'd100'} = ${total}  [${rolls.join(', ')}]`); }
    if (k === 'grupo' || k === 'party') return void grupoCmd(c, isDm, rest);
    const DMCMD = { pelea: 'INICIAR PELEA: busca o crea las criaturas que menciono, arma la pelea con crear_pelea y narra cómo empieza', criatura: 'REGISTRAR CRIATURA en el bestiario con crear_criatura (pasa mi texto al formato; solo los 7 atributos base, tú no calculas lo demás; si falta algo invéntalo coherente)', objeto: 'REGISTRAR OBJETO con crear_objeto (pasa mi texto al formato)' };
    if (DMCMD[k]) { if (!isDm) fail('solo la DM'); if (!rest.trim()) fail(`escribe el texto: !${k} ...`); post(who, 'jugador', `[${DMCMD[k]}] ${rest.trim()}`, from); return void queueNarrate(0); }
    if (k === 'sobrevivir') { const x = c ?? fail('no tienes personaje'); ACT.sobrevivir({ dm: true }, { id: x.id }); post('Sistema', 'dados', `☠ Tirada de supervivencia: ${x.notif}`, from); x.notif = ''; return; }
    if (k === 'ayuda' || k === 'help' || k === 'comandos') return void post('Sistema', 'sistema', 'Escribe !help: en la página se abre la lista de comandos.', from);
    fail(`no conozco !${cmd} (usa !ayuda)`);
  }
}
const ACT_REST = {
  narrar() { queueNarrate(0); },
  aiConfig(u, { prompt, manual, auto }) { S.ai.prompt = str(prompt, 20000); S.ai.manual = str(manual, 200000); S.ai.auto = !!auto; },
  memAdd(u, { texto, charId }) { const t = str(texto, 500); if (t) qMem.add.run(Date.now(), t, charId ? getChar(charId).id : null); },
  memDel(u, { id }) { qMem.del.run(int(id, 0, 1e9)); },
  // Deshace la última respuesta del narrador: vuelve el juego a como estaba y borra lo que dijo/hizo (lo que escribieron los jugadores se queda).
  deshacer() {
    if (narrBusy) fail('el narrador está escribiendo, espera');
    const b = qR.last.get() ?? fail('no hay nada que deshacer');
    const old = JSON.parse(b.estado); for (const k of Object.keys(S)) delete S[k]; Object.assign(S, old); S.ai.busy = false;
    qM.undo.run(b.msg); qR.del.run(b.id);
    post('Sistema', 'sistema', `⏪ La DM deshizo lo último (${b.motivo})`);
  },
  borrarChat() { qM.clear.run(); },
  toggleIA(u, { room }) { const r = getRoom(room); r.ia = !r.ia; rlog(r, r.ia ? 'IA de enemigos activada' : 'IA de enemigos desactivada'); },
  seen(u, { id }) { const c = getChar(id); owns(u, c); c.notif = ''; },
};
Object.assign(ACT, ACT_REST);

// ---------- narrador (Gemini con herramientas) ----------
// El modelo narra; TODO lo que cambia el juego (dados, objetos, vida, estados, lugar, peleas) pasa por herramientas que corren aquí,
// con dados de verdad (crypto) y las mismas validaciones que la página. El estado de la partida se le manda en cada turno, así no "se desconfigura".
const AI_KEY = process.env.GEMINI_API_KEY || process.env.LLM_API_KEY, AI_BASE = process.env.GEMINI_BASE || 'https://generativelanguage.googleapis.com/v1beta/openai';
// los flash grandes se saturan (2026-11: +45 s sin responder); los lite responden en ~1 s
const AI_MODELS = (process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite,gemini-flash-lite-latest').split(',');
const NARR = { name: 'Narrador', dm: true };
const qM = { add: Q('INSERT INTO mensajes (at, autor, tipo, texto) VALUES (?, ?, ?, ?)'), recent: Q('SELECT * FROM mensajes ORDER BY id DESC LIMIT ?'), last: Q('SELECT max(id) AS id FROM mensajes'),
  undo: Q("DELETE FROM mensajes WHERE id > ? AND tipo != 'jugador'"), clear: Q('DELETE FROM mensajes') };
const qMem = { all: Q('SELECT * FROM memoria ORDER BY id'), add: Q('INSERT INTO memoria (at, texto, char) VALUES (?, ?, ?)'), del: Q('DELETE FROM memoria WHERE id = ?') };
const qR = { add: Q('INSERT INTO respaldos (at, motivo, msg, estado) VALUES (?, ?, ?, ?)'), last: Q('SELECT * FROM respaldos ORDER BY id DESC LIMIT 1'), del: Q('DELETE FROM respaldos WHERE id = ?'),
  trim: Q('DELETE FROM respaldos WHERE id NOT IN (SELECT id FROM respaldos ORDER BY id DESC LIMIT 30)') };
// Foto del juego para "Deshacer" (las últimas 30: se puede regresar varios pasos)
const backup = motivo => { qR.add.run(Date.now(), motivo, qM.last.get()?.id ?? 0, JSON.stringify(S)); qR.trim.run(); };
const post = (autor, tipo, texto, from = '') => { qM.add.run(Date.now(), autor, tipo, String(texto).slice(0, 12000)); if (from !== 'dc') toDiscord(autor, tipo, String(texto)); };
let narrTimer = null, narrBusy = false, narrAgain = false, roundDue = null; // roundDue: pelea en rol donde ya actuaron todos
// Escena con varios: el narrador espera a que actúen todos los que están jugando en ese lugar (los que usaron !r en las últimas 2 h),
// o 3 minutos, para que nadie se quede trabado. La DM lo fuerza con !narra / "Narrar ahora".
const qW = { lastNarr: Q("SELECT max(id) AS id FROM mensajes WHERE tipo = 'narrador'"), actors: Q("SELECT DISTINCT autor FROM mensajes WHERE tipo = 'jugador' AND id > ?"), active: Q("SELECT DISTINCT autor FROM mensajes WHERE tipo = 'jugador' AND at > ?") };
// Grupo (!grupo): el narrador no avanza hasta que actúen TODOS los del grupo (la DM puede forzar con !narra). Sin grupo = responde de una.
const grupoDe = c => c && S.grupos.find(g => g.miembros.includes(c.id));
function waitTurn(c) {
  const fr = c && S.rooms.find(r => r.rol && r.status === 'combat' && r.fighters.some(f => f.charId === c.id));
  const g = fr ? { nombre: fr.name, miembros: fr.fighters.filter(f => f.charId && alive(f)).map(f => f.charId) } : grupoDe(c); // en pelea: esperar a todos los que pelean
  if (!g) return queueNarrate();
  const acted = new Set(qW.actors.all(qW.lastNarr.get()?.id ?? 0).map(r => r.autor));
  const group = g.miembros.map(id => S.chars.find(x => x.id === id)).filter(x => x && !(x.muerte?.intentos >= 5)), missing = group.filter(x => !acted.has(x.name));
  if (!missing.length) { if (fr) roundDue = fr.id; return queueNarrate(); }
  clearTimeout(narrTimer);
  post('Sistema', 'sistema', `⏳ Grupo ${g.nombre}: ${group.length - missing.length}/${group.length} acciones · falta: ${missing.map(x => x.name).join(', ')}`);
}
function grupoCmd(c, isDm, rest) {
  const [sub = '', ...more] = rest.trim().split(/\s+/), arg = more.join(' ').trim(), k = sub.toLowerCase(), g = grupoDe(c);
  const show = x => `👥 ${x.nombre}: ${x.miembros.map(id => S.chars.find(y => y.id === id)?.name).filter(Boolean).join(', ')} (líder ${S.chars.find(y => y.id === x.lider)?.name ?? '¿?'})`;
  if (!k) return post('Sistema', 'sistema', S.grupos.length ? S.grupos.map(show).join('\n') : 'No hay grupos. Crea uno: !grupo crear <nombre>');
  if (k === 'crear') { if (!c) fail('la DM no entra en grupos'); if (g) fail(`ya estás en ${g.nombre}: !grupo salir primero`);
    const x = { id: S.seq++, nombre: str(arg, 40) || `de ${c.name}`, miembros: [c.id], lider: c.id }; S.grupos.push(x); return post('Sistema', 'sistema', `👥 ${c.name} formó el grupo ${x.nombre}. Los demás entran con: !grupo unir ${x.nombre}`); }
  if (k === 'unir') { if (!c) fail('la DM no entra en grupos'); if (g) fail(`ya estás en ${g.nombre}`);
    const x = S.grupos.find(y => y.nombre.toLowerCase() === arg.toLowerCase()) ?? fail(`no hay grupo "${arg}"`); x.miembros.push(c.id); return post('Sistema', 'sistema', `👥 ${c.name} se une a ${x.nombre}. ${show(x)}`); }
  if (k === 'salir') { if (!g) fail('no estás en un grupo'); g.miembros = g.miembros.filter(id => id !== c.id);
    if (!g.miembros.length) S.grupos.splice(S.grupos.indexOf(g), 1); else if (g.lider === c.id) g.lider = g.miembros[0];
    post('Sistema', 'sistema', `👥 ${c.name} sale de ${g.nombre}`); return waitTurn(S.chars.find(x => x.id === g.miembros[0])); }
  if (k === 'disolver' || k === 'disband') {
    const x = isDm && arg ? S.grupos.find(y => y.nombre.toLowerCase() === arg.toLowerCase()) ?? fail(`no hay grupo "${arg}"`) : g ?? fail('no estás en un grupo');
    if (!isDm && x.lider !== c.id) fail('solo el líder (o la DM) disuelve el grupo');
    S.grupos.splice(S.grupos.indexOf(x), 1); return post('Sistema', 'sistema', `👥 Se disolvió el grupo ${x.nombre}`); }
  fail('usa: !grupo · !grupo crear <nombre> · !grupo unir <nombre> · !grupo salir · !grupo disolver');
}
const queueNarrate = (ms = 2500) => { clearTimeout(narrTimer); narrTimer = setTimeout(narrate, ms); };

// Eventos aleatorios: se tira de verdad aquí y el narrador solo lo cuenta.
const EVENTS = [[25, 'encuentro con una criatura hostil'], [15, 'aparece una criatura o persona no hostil (NPC)'], [18, 'encuentran un objeto o algo de valor'],
  [15, 'anomalía extraña del nivel (luces, sonidos, geometría imposible)'], [15, 'descubren un lugar nuevo, un atajo o una salida a otro nivel'], [12, 'trampa o peligro del entorno']];
function randomEvent() { let n = crypto.randomInt(EVENTS.reduce((t, [w]) => t + w, 0)); for (const [w, e] of EVENTS) if ((n -= w) < 0) return e; }
// A quién se refiere un nombre: personaje (por nombre o jugador) o un luchador de una pelea activa (enemigos).
function tgt(name) {
  const n = String(name ?? '').trim().toLowerCase();
  const c = S.chars.find(x => x.name.toLowerCase() === n || x.jugador.toLowerCase() === n) ?? S.chars.find(x => n && x.name.toLowerCase().startsWith(n));
  for (const r of S.rooms.filter(r => r.status === 'combat' || r.status === 'lobby'))
    for (const f of r.fighters) if (c ? f.charId === c.id : ent(f)?.name.toLowerCase() === n) return { e: ent(f), r, f };
  if (c) return { e: c };
  fail(`no encuentro a "${name}"`);
}
const charT = name => { const t = tgt(name); return t.e.inv ? t.e : fail(`${name} no es un personaje`); };
const lvlBy = n => n ? S.levels.find(l => l.nombre.toLowerCase().includes(String(n).toLowerCase())) ?? null : null;
const J = (v, what) => { if (v && typeof v === 'object') return v; try { return JSON.parse(v); } catch { fail(`${what}: el JSON está mal escrito`); } };
const did = (txt, ret = {}) => { post('Narrador', 'accion', txt); return { ok: true, ...ret }; };
const str_ = d => ({ type: 'string', description: d }), num_ = d => ({ type: 'number', description: d });
const sign = v => `${v > 0 ? '+' : ''}${Math.round(v)}`;
// nombre: [descripción, parámetros, obligatorios, función]
const TOOLS = {
  ver_formato: ['Devuelve el formato exacto que entiende el motor. Pídelo antes de crear/editar.', { tipo: { type: 'string', enum: ['criatura', 'objeto', 'efectos'] } }, ['tipo'],
    ({ tipo }) => ({ formato: { criatura: CREATURE_PROMPT, objeto: ITEM_PROMPT, efectos: EFX_DOC }[tipo] ?? fail('tipo inválido') })],
  calcular: ['Calcula una fórmula sin tirar dados ni mostrar nada en el chat. Puede usar stats (FUE, CON, AGI, DES, INT, SAB, CAR) y derivadas (PV, ATKF, DEFF, ESQ...) de un personaje o enemigo, y floor/min/max/round.',
    { expresion: str_('Ej. "floor(FUE/10)*2 + 5", "PV*0.3"'), personaje: str_('De quién son las stats (opcional)') }, ['expresion'],
    ({ expresion, personaje }) => { const e = personaje ? tgt(personaje).e : null; if (/\bd\d|dd\(/i.test(expresion)) fail('para dados usa tirar_dados'); return { resultado: ev(str(expresion, 200), e ? derived(e) : {}) }; }],
  editar_objeto: ['Cambia un objeto del catálogo (manda solo los campos que cambian, formato de objetos). Los que ya lo tienen se actualizan.', { objeto: str_('Nombre o #id'), cambios_json: str_('JSON con los campos a cambiar') }, ['objeto', 'cambios_json'],
    ({ objeto, cambios_json }) => {
      const id = /^#?(\d+)$/.exec(String(objeto).trim())?.[1], it = id ? S.items.find(x => x.id === +id) : matchItem(S.items, objeto);
      if (!it) fail(`no hay "${objeto}" en el catálogo`);
      const { bonos, ...rest } = it; ACT.saveItem(NARR, { id: it.id, data: { ...rest, bonificaciones: bonos.map(b => ({ stat: b.stat, valor: b.val })), ...J(cambios_json, 'cambios') }, img: it.img });
      return did(`✧ ${it.nombre} actualizado en el catálogo`);
    }],
  tirar_dados: ['Tira dados de verdad (azar real). Úsala SIEMPRE que haya azar o una prueba (percepción, sigilo, suerte, crear personaje, daño fuera de pelea). Puede usar las stats del personaje: "d100 + floor(SAB/10)", "3d6+FUE". Todos ven la tirada.',
    { expresion: str_('Dados o fórmula: "d100", "3d6+2", "d100 + floor(AGI/10)"'), motivo: str_('Para qué es'), personaje: str_('Cuyas stats se usan (opcional)'), dificultad: num_('Opcional: éxito si total >= dificultad') }, ['expresion', 'motivo'],
    ({ expresion, motivo, personaje, dificultad }) => {
      const e = personaje ? tgt(personaje).e : null; rolls = [];
      const total = ev(str(expresion, 200), e ? derived(e) : {}), dif = dificultad != null && dificultad !== '' ? num(dificultad) : null;
      const ok = dif == null ? null : typeof total === 'boolean' ? total : total >= dif;
      post('Narrador', 'dados', `${e ? `${e.name} · ` : ''}${str(motivo, 120)}: ${expresion} = ${total}${ok == null ? '' : ok ? ` (necesitaba ${dif}) ✔ éxito` : ` (necesitaba ${dif}) ✘ fallo`}  [${rolls.join(', ')}]`);
      return { total, exito: ok, dados: rolls };
    }],
  ver_personaje: ['Ficha completa de un personaje (stats, inventario, habilidades con efectos, estados, dónde está). Úsala antes de decidir algo que dependa de su ficha.',
    { personaje: str_('Nombre del personaje o del jugador') }, ['personaje'],
    ({ personaje }) => {
      const c = charT(personaje), d = derived(c);
      return { nombre: c.name, jugador: c.jugador, raza: c.raza, clases: c.clases, raiz: c.raiz, faccion: c.faccion, nivel: c.nivel, xp: `${c.xp}/${c.xpMax}`, lugar: c.lugar, dinero: money(c.dinero),
        pv: `${c.cur.pv}/${d.PV}`, mana: `${c.cur.pma}/${d.PMA}`, energia: `${c.cur.pe}/${d.PE}`, caido: c.dead, estados: c.st ?? [], stats: c.stats, bonos: c.bonos,
        derivadas: Object.fromEntries(Object.keys(S.formulas).map(k => [k, d[k]])), rasgos: c.rasgos, notas: c.notas, secuelas: c.secuelas,
        equipado: equipped(c).map(i => i.nombre), inventario: c.inv.map(i => ({ nombre: i.nombre, cant: i.cant, rareza: i.rareza })),
        habilidades: c.abilities.map(a => ({ nombre: a.name, equipada: c.abEquip.includes(a.id), tipo: a.tipo, pasiva: a.pasiva, desc: a.desc.slice(0, 300), efectos: a.efectos, notas: a.notas })),
        recetas: c.recetas.map(id => S.recipes.find(r => r.id === id)?.nombre).filter(Boolean) };
    }],
  buscar: ['Busca en el catálogo de objetos, el bestiario o las recetas y devuelve las fichas completas.',
    { tipo: { type: 'string', enum: ['objetos', 'criaturas', 'recetas'] }, texto: str_('Parte del nombre (vacío = todo)') }, ['tipo'],
    ({ tipo, texto = '' }) => {
      const t = String(texto).toLowerCase(), list = { objetos: S.items, criaturas: S.bestiary, recetas: S.recipes }[tipo] ?? fail('tipo inválido');
      return list.filter(x => x.nombre.toLowerCase().includes(t)).slice(0, 8).map(({ img, ...x }) => x);
    }],
  editar_personaje: ['Cambia datos de la ficha (crear personaje, raza inicial, subir de nivel, stats...). Solo manda los campos que cambian. "bonos" REEMPLAZA la lista: manda la lista completa.',
    { personaje: str_('Nombre'), cambios_json: str_('JSON con cualquiera de: raza, clases, raiz, faccion, nivel, xp, xpMax, rasgos, notas, secuelas, aliados, desc, stats {FUE,CON,AGI,DES,INT,SAB,CAR}, bonos [{src, stat, val}] (ej. bonos de raza)'), motivo: str_('Qué pasó') }, ['personaje', 'cambios_json'],
    ({ personaje, cambios_json, motivo }) => {
      const c = charT(personaje), ch = J(cambios_json, 'cambios'), keys = ['raza', 'clases', 'raiz', 'faccion', 'nivel', 'xp', 'xpMax', 'rasgos', 'notas', 'secuelas', 'aliados', 'desc', 'stats', 'bonos'];
      const x = cleanChar({ ...structuredClone(c), ...Object.fromEntries(keys.filter(k => k in ch).map(k => [k, k === 'stats' ? { ...c.stats, ...ch.stats } : ch[k]])) }, c);
      S.chars[S.chars.indexOf(c)] = x;
      return did(`📜 Ficha de ${c.name}: ${str(motivo, 160) || Object.keys(ch).join(', ')}`, { ficha: { raza: x.raza, nivel: x.nivel, stats: x.stats, bonos: x.bonos } });
    }],
  dar_objeto: ['Da un objeto del catálogo a un personaje (si no existe, créalo antes con crear_objeto).', { personaje: str_('Nombre'), objeto: str_('Nombre del objeto'), cantidad: num_('Cuántos') }, ['personaje', 'objeto'],
    ({ personaje, objeto, cantidad = 1 }) => { const c = charT(personaje), id = /^#?(\d+)$/.exec(String(objeto).trim())?.[1]; ACT.giveItem(NARR, { charId: c.id, itemId: id ? +id : String(objeto), cant: cantidad });
      return did(`🎒 ${c.name} recibe ${id ? S.items.find(i => i.id === +id)?.nombre : objeto} x${int(cantidad, 1, 9999)}`); }],
  quitar_objeto: ['Quita (o gasta) un objeto del inventario de un personaje.', { personaje: str_('Nombre'), objeto: str_('Nombre'), cantidad: num_('Cuántos') }, ['personaje', 'objeto'],
    ({ personaje, objeto, cantidad = 1 }) => {
      const c = charT(personaje), id = /^#?(\d+)$/.exec(String(objeto).trim())?.[1], it = c.inv.find(i => id ? i.id === +id : matchItem([i], objeto)) ?? fail(`${c.name} no tiene ${objeto}`), n = Math.min(it.cant, int(cantidad, 1, 9999));
      dropFromInv(c, it, n); return did(`🎒 ${c.name} pierde ${it.nombre} x${n}`);
    }],
  dar_dinero: ['Da o quita dinero. Monedas: C cobre, P plata (100 C), O oro (100 P), Pt platino, E estelar, D dimensional.', { personaje: str_('Nombre'), cantidad: str_('Ej. "3 P", "1 O 50 P"; con "-" delante quita') }, ['personaje', 'cantidad'],
    ({ personaje, cantidad }) => { const c = charT(personaje); ACT.giveMoney(NARR, { charId: c.id, cant: String(cantidad) }); return did(`💰 ${c.name}: ${cantidad} (ahora ${money(c.dinero)})`); }],
  cambiar_recursos: ['Sube o baja PV, maná o energía FUERA del motor de peleas (trampas, caídas, comida, descanso, sangrado narrativo). Negativo = daño/gasto. Si es al azar, tira primero con tirar_dados.',
    { personaje: str_('Personaje o enemigo'), pv: num_('Cambio de PV'), mana: num_('Cambio de maná'), energia: num_('Cambio de energía'), motivo: str_('Por qué') }, ['personaje', 'motivo'],
    ({ personaje, pv = 0, mana = 0, energia = 0, motivo }) => {
      const { e, r, f } = tgt(personaje), d = derived(e), clamp = (v, max) => Math.max(0, Math.min(max, Math.round(v)));
      pv = num(pv); mana = num(mana); energia = num(energia);
      e.cur.pv = clamp(e.cur.pv + pv, d.PV); e.cur.pma = clamp(e.cur.pma + mana, d.PMA); e.cur.pe = clamp(e.cur.pe + energia, d.PE);
      if (f && pv) fx(r, pv < 0 ? { t: 'hit', to: f.fid, v: -Math.round(pv) } : { t: 'heal', to: f.fid, v: Math.round(pv) });
      let fall = '';
      if (e.cur.pv <= 0 && !e.dead) {
        const saved = e.inv && rescue(e, S.chars.filter(x => x !== e && x.owner && !x.dead && (!e.lugar || x.lugar === e.lugar)));
        if (saved) fall = ` · ${saved}`; else { e.dead = true; if (e.inv) e.muerte = { intentos: 0 }; fall = ` · ¡${e.name} cae${e.inv ? ': tiradas de supervivencia' : ''}!`; if (r) checkEnd(r); }
      }
      else if (e.cur.pv > 0 && e.dead && e.inv) { e.dead = false; e.muerte = null; }
      const parts = [pv && `${sign(pv)} PV`, mana && `${sign(mana)} maná`, energia && `${sign(energia)} energía`].filter(Boolean);
      return did(`${pv < 0 ? '🩸' : '✚'} ${e.name}: ${parts.join(', ') || 'sin cambios'} (${str(motivo, 120)})${fall}`, { pv: `${e.cur.pv}/${d.PV}`, mana: `${e.cur.pma}/${d.PMA}`, energia: `${e.cur.pe}/${d.PE}` });
    }],
  aplicar_estado: ['Pone un estado (Miedo, Sangrado, Veneno, Sueño, buffs...) a un personaje o enemigo. En pelea el motor lo aplica solo cada turno.',
    { personaje: str_('Personaje o enemigo'), estado_json: str_('{"nombre":"Sangrado","turnos":3,"por_turno":{"dano":"1d4"},"mods":{"AGI":-2},"no_ataca":false,"pierde_turno":false,"no_magia":false,"sin_energia":false}') }, ['personaje', 'estado_json'],
    ({ personaje, estado_json }) => {
      const { e, r, f } = tgt(personaje), est = cleanEstado(J(estado_json, 'estado'));
      if (r && f) giveSt(r, f, est); else { e.st = (e.st ?? []).filter(x => x.nombre.toLowerCase() !== est.nombre.toLowerCase()); e.st.push(est); }
      return did(`✦ ${e.name} queda con ${est.nombre} (${est.turnos} turnos)`);
    }],
  quitar_estado: ['Quita un estado.', { personaje: str_('Nombre'), estado: str_('Nombre del estado') }, ['personaje', 'estado'],
    ({ personaje, estado }) => { const { e } = tgt(personaje); e.st = (e.st ?? []).filter(x => x.nombre.toLowerCase() !== String(estado).toLowerCase()); return did(`✦ ${e.name} ya no tiene ${estado}`); }],
  mover: ['Cambia dónde están personajes (se guarda y se ve en la página; si el lugar es un Nivel conocido, cambia el fondo).',
    { personajes: { type: 'array', items: { type: 'string' }, description: 'Nombres, o ["todos"]' }, lugar: str_('Dónde están, ej. "Nivel 0 - pasillo junto a la máquina expendedora"'), nivel: str_('Nombre del Nivel para el fondo (opcional)') }, ['personajes', 'lugar'],
    ({ personajes, lugar, nivel }) => {
      const names = Array.isArray(personajes) ? personajes : [personajes];
      const list = names.some(n => /^todos$/i.test(n)) ? S.chars.filter(c => c.owner) : names.map(charT);
      const lv = lvlBy(nivel);
      for (const c of list) { c.lugar = str(lugar, 200); if (lv) c.nivelId = lv.id; }
      return did(`📍 ${list.map(c => c.name).join(', ')} → ${lugar}`);
    }],
  crear_objeto: ['Crea un objeto nuevo en el catálogo (luego dalo con dar_objeto). Usa el formato de objetos y efectos de abajo.', { objeto_json: str_('JSON del objeto') }, ['objeto_json'],
    ({ objeto_json }) => { const r = ACT.saveItem(NARR, { data: J(objeto_json, 'objeto') }), it = S.items.find(i => i.id === r.id); return did(`✧ Objeto nuevo: ${it.nombre} (${it.rareza})`, { nombre: it.nombre }); }],
  crear_criatura: ['Crea una criatura nueva en el bestiario (formato de criaturas de abajo, con habilidades y efectos).', { criatura_json: str_('JSON de la criatura') }, ['criatura_json'],
    ({ criatura_json }) => { const r = ACT.saveCreature(NARR, { data: J(criatura_json, 'criatura') }), c = S.bestiary.find(i => i.id === r.id); return did(`☠ Criatura nueva en el bestiario: ${c.nombre}`, { nombre: c.nombre }); }],
  editar_criatura: ['Cambia una criatura del bestiario (ej. ponerle habilidades). Manda solo los campos que cambian; "habilidades" reemplaza la lista.', { criatura: str_('Nombre'), cambios_json: str_('JSON con los campos a cambiar') }, ['criatura', 'cambios_json'],
    ({ criatura, cambios_json }) => {
      const c = S.bestiary.find(x => x.nombre.toLowerCase() === String(criatura).toLowerCase()) ?? fail(`"${criatura}" no está en el bestiario`);
      ACT.saveCreature(NARR, { id: c.id, data: { ...c, ...J(cambios_json, 'cambios') }, img: c.img }); return did(`☠ ${c.nombre} actualizada en el bestiario`);
    }],
  dar_habilidad: ['Le enseña una habilidad o pasiva nueva a un personaje (formato de habilidades + efectos de abajo).', { personaje: str_('Nombre'), habilidad_json: str_('JSON de la habilidad') }, ['personaje', 'habilidad_json'],
    ({ personaje, habilidad_json }) => {
      const c = charT(personaje), a = cleanAbility(J(habilidad_json, 'habilidad'));
      c.abilities.push(a); if (!inActiveFight(c) && c.abEquip.length < slotsOf(c)) c.abEquip.push(a.id);
      return did(`✦ ${c.name} aprende ${a.name}${a.pasiva ? ' (pasiva)' : ''}`);
    }],
  crear_receta: ['Crea una receta de fabricación.', { receta_json: str_('{"nombre":"","ingredientes":[{"objeto":"","cant":1}],"resultado":{"objeto":"","cant":1},"notas":""}') }, ['receta_json'],
    ({ receta_json }) => { const x = J(receta_json, 'receta'); ACT.saveRecipe(NARR, { receta: x }); return did(`⚒ Receta nueva: ${x.nombre || x.resultado?.objeto}`); }],
  ensenar_receta: ['Un personaje aprende una receta.', { personaje: str_('Nombre'), receta: str_('Nombre de la receta') }, ['personaje', 'receta'],
    ({ personaje, receta }) => { const c = charT(personaje); ACT.teachRecipe(NARR, { charId: c.id, id: String(receta) }); return did(`⚒ ${c.name} aprende la receta ${receta}`); }],
  crear_pelea: ['Empieza una pelea con criaturas del bestiario (si no existen o no tienen habilidades, créalas/edítalas antes). Se juega en el rol: cada ronda la resuelves con pelea_ronda.',
    { nombre: str_('Nombre de la pelea'),
      enemigos: { type: 'array', items: { type: 'object', properties: { criatura: str_('Nombre en el bestiario'), cantidad: num_('Cuántos'), nivel: num_('Nivel (opcional)') }, required: ['criatura'] } },
      jugadores: { type: 'array', items: { type: 'string' }, description: 'Personajes que pelean' }, nivel: str_('Nivel para el fondo (opcional)') }, ['nombre', 'enemigos', 'jugadores'],
    ({ nombre, enemigos, jugadores, nivel }) => {
      const { id } = ACT.createRoom(NARR, { name: nombre, level: lvlBy(nivel)?.id }), r = getRoom(id);
      try {
        for (const x of enemigos ?? []) {
          const cr = S.bestiary.find(c => c.nombre.toLowerCase() === String(x.criatura).toLowerCase()) ?? fail(`"${x.criatura}" no está en el bestiario: créala antes`);
          if (!cr.habilidades.some(h => !h.pasiva)) fail(`${cr.nombre} no tiene ataques: dale habilidades con editar_criatura antes de la pelea`);
          ACT.addEnemy(NARR, { room: id, creature: cr.id, n: x.cantidad ?? 1, row: x.fila === 'retaguardia' ? 'back' : 'front', nivel: x.nivel });
        }
        for (const n of jugadores ?? []) { const c = charT(n); if (!c.dead) join(r, c, 'front'); }
        r.rol = true; ACT.start(NARR, { room: id }); // se juega en el rol: cada ronda la resuelve pelea_ronda
      } catch (e) { S.rooms.splice(S.rooms.indexOf(r), 1); throw e; }
      return did(`⚔ ¡Pelea! ${nombre} · ${r.fighters.filter(f => f.side === 'B').map(f => ent(f).name).join(', ')} — digan qué hacen con !r`, { pelea: id, orden: r.order.map(fid => ent(fighter(r, fid)).name) });
    }],
  pelea_estado: ['La pelea activa: quién está, vida, fila, estados, de quién es el turno y qué habilidades puede usar cada personaje.', { pelea: str_('Nombre (opcional: la activa)') }, [],
    ({ pelea }) => { const r = rolFight(pelea), cf = current(r);
      return { pelea: r.name, ronda: r.round, turno_de: cf && ent(cf).name, orden: r.order.map(fid => ent(fighter(r, fid))?.name),
        luchadores: r.fighters.map(f => { const e = ent(f), d = derived(e); return { nombre: e.name, bando: f.side === 'A' ? 'grupo' : 'enemigo',
          pv: `${e.cur.pv}/${d.PV}`, mana: `${e.cur.pma}/${d.PMA}`, energia: `${e.cur.pe}/${d.PE}`, caido: e.dead, estados: (e.st ?? []).map(x => `${x.nombre}(${x.turnos})`),
          habilidades: f.charId ? abilitiesOf(e).filter(a => !a.pasiva).map(a => `${a.name} (${a.pa} PA${a.mana ? `, ${a.mana} maná` : ''}${a.en ? `, ${a.en} energía` : ''}; ${a.lado}, ${a.objetivo === 'fila' ? 'todos' : a.objetivo})`) : undefined }; }) }; }],
  pelea_ronda: ['Resuelve UNA ronda completa de la pelea con el motor: dados reales, daño, defensa, esquivas automáticas, estados, y los enemigos atacan solos. Pasa lo que declaró cada jugador; el que no declare, no hace nada. Devuelve el registro de la ronda para que lo narres con esos números.',
    { pelea: str_('Nombre (opcional: la activa)'),
      acciones: { type: 'array', items: { type: 'object', properties: { personaje: str_('Quién'), accion: { type: 'string', enum: ['atacar', 'huir', 'nada'] }, habilidad: str_('Nombre de la habilidad u objeto (vacío = ataque básico)'), objetivo: str_('A quién (nombre del enemigo o aliado)'), veces: num_('Cuántas veces la usa si le alcanzan los PA (1-4)') }, required: ['personaje', 'accion'] } } }, ['acciones'],
    ({ pelea, acciones }) => { const r = rolFight(pelea); return resolveRound(r, acciones); }],
  repartir_botin: ['Cierra el botín de una pelea ganada (cada objeto va a quien lo votó; empates al azar).', { pelea: str_('Nombre de la pelea') }, ['pelea'],
    ({ pelea }) => {
      const r = S.rooms.find(x => x.name.toLowerCase() === String(pelea).toLowerCase() && x.status === 'loot') ?? fail('no hay botín pendiente en esa pelea');
      ACT.closeLoot(NARR, { room: r.id }); return did(`🎁 Botín de ${r.name} repartido`, { registro: r.log.slice(-8) });
    }],
  dar_xp: ['Da experiencia (después de peleas, logros, buen rol). Si llega al máximo sube de nivel solo.', { personajes: { type: 'array', items: { type: 'string' }, description: 'Nombres, o ["todos"]' }, cantidad: num_('XP'), motivo: str_('Por qué') }, ['personajes', 'cantidad'],
    ({ personajes, cantidad, motivo }) => {
      const names = Array.isArray(personajes) ? personajes : [personajes], list = names.some(n => /^todos$/i.test(n)) ? S.chars.filter(c => c.owner && !(c.muerte?.intentos >= 5)) : names.map(charT), n = int(cantidad, 0, 1e9), ups = [];
      for (const c of list) { c.xp += n; while (c.xpMax > 0 && c.xp >= c.xpMax) { c.xp -= c.xpMax; c.nivel++; ups.push(`${c.name} sube a nivel ${c.nivel}`); } }
      return did(`⭐ +${n} XP para ${list.map(c => c.name).join(', ')}${motivo ? ` (${str(motivo, 100)})` : ''}${ups.length ? ` · ⬆ ${ups.join(' · ')}` : ''}`, { subidas: ups });
    }],
  guardar_memoria: ['Guarda un hecho importante para no olvidarlo (NPCs, pistas, promesas, decisiones, lugares, secretos). Con personaje = memoria de esa persona (lo que vivió/sabe); sin personaje = memoria global de la campaña. Se te muestra siempre.',
    { texto: str_('El hecho, corto'), personaje: str_('Opcional: de quién es la memoria') }, ['texto'],
    ({ texto, personaje }) => { qMem.add.run(Date.now(), str(texto, 500), personaje ? charT(personaje).id : null); return { ok: true }; }],
  ver_nivel: ['Info de un Nivel de los Backrooms: descripción, criaturas que viven ahí (con sus stats en el bestiario) y efectos que afectan a todos en peleas ahí. Sin nombre = lista de niveles.',
    { nivel: str_('Nombre del nivel (opcional)') }, [],
    ({ nivel }) => {
      if (!nivel) return S.levels.map(l => ({ nombre: l.nombre, descripcion: (l.descripcion ?? '').slice(0, 200), criaturas: l.criaturas ?? [] }));
      const l = lvlBy(nivel) ?? fail(`no hay nivel "${nivel}": créalo con editar_nivel`), k = l.nombre.toLowerCase();
      const cr = S.bestiary.filter(c => (l.criaturas ?? []).some(n => n.toLowerCase() === c.nombre.toLowerCase()) || `${c.habitat?.habitat} ${c.habitat?.distribucion}`.toLowerCase().includes(k.replace(/^nivel\s*/, 'nivel ')));
      return { nombre: l.nombre, descripcion: l.descripcion ?? '', efectos_en_pelea: l.estados ?? [], tiene_fondo: !!l.img,
        criaturas: cr.map(c => ({ nombre: c.nombre, nivel: c.nivel, peligrosidad: c.peligrosidad, stats: c.stats, habilidades: c.habilidades.map(a => a.name), comportamiento: c.comportamiento?.en_combate })) };
    }],
  editar_nivel: ['Crea o cambia un Nivel: descripción, criaturas que viven ahí y estados que afectan a TODOS en las peleas de ese nivel (ej. Oscuridad con mods PREF -10). La imagen de fondo la sube la DM.',
    { nivel: str_('Nombre del nivel'), descripcion: str_('Cómo es, peligros, reglas del lugar'), criaturas: { type: 'array', items: { type: 'string' }, description: 'Nombres del bestiario que viven ahí' }, estados_json: str_('Lista JSON de estados de pelea, formato de estados') }, ['nivel'],
    ({ nivel, descripcion, criaturas, estados_json }) => {
      let l = S.levels.find(x => x.nombre.toLowerCase() === String(nivel).toLowerCase()) ?? lvlBy(nivel);
      if (!l) { l = { id: S.seq++, nombre: str(nivel, 60), img: '' }; S.levels.push(l); }
      if (descripcion != null) l.descripcion = str(descripcion, 3000);
      if (criaturas) l.criaturas = criaturas.map(x => str(x, 60)).filter(Boolean);
      if (estados_json) { const v = J(estados_json, 'estados'); l.estados = (Array.isArray(v) ? v : [v]).slice(0, 6).map(cleanEstado); }
      return did(`🗺 Nivel ${l.nombre} actualizado`);
    }],
  avanzar_tiempo: ['Avanza el reloj de personajes (cada uno lleva su propio día y hora, porque no todos juegan al mismo ritmo). Úsala cuando pase tiempo en la historia: viajes, descansos, esperas.',
    { personajes: { type: 'array', items: { type: 'string' }, description: 'Nombres, o ["todos"]' }, horas: num_('Horas que pasan'), motivo: str_('Qué pasó en ese tiempo') }, ['personajes', 'horas'],
    ({ personajes, horas, motivo }) => {
      const names = Array.isArray(personajes) ? personajes : [personajes], list = names.some(n => /^todos$/i.test(n)) ? S.chars.filter(c => c.owner) : names.map(charT), h = num(horas, 0, 24 * 365);
      for (const c of list) { const t = (c.tiempo ??= { dia: 1, hora: 8 }), tot = t.hora + Math.round(h); t.dia += Math.floor(tot / 24); t.hora = tot % 24; }
      return did(`⏳ ${list.map(c => `${c.name}: día ${c.tiempo.dia}, ${String(c.tiempo.hora).padStart(2, '0')}:00`).join(' · ')}${motivo ? ` (${str(motivo, 100)})` : ''}`);
    }],
  olvidar_memoria: ['Borra de la memoria un hecho que ya no sirve (por su #número).', { id: num_('Número') }, ['id'], ({ id }) => { qMem.del.run(int(id, 0, 1e9)); return { ok: true }; }],
};
const TOOL_DEFS = Object.entries(TOOLS).map(([name, [description, properties, required]]) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } }));

const SYS = `Eres el narrador y Dungeon Master de una partida de rol de terror/misterio en los Backrooms, por chat, con varios jugadores.
REGLAS DURAS:
- NUNCA inventes resultados de dados ni números. Todo azar va con tirar_dados (aleatorio de verdad) y todo cambio con su herramienta (objetos, dinero, vida, estados, lugar, fichas, peleas). Si no llamaste la herramienta, no pasó.
- El ESTADO DE LA PARTIDA de abajo es la verdad. Si contradice el chat, manda el estado.
- Cada jugador controla solo a su personaje: no decidas lo que hacen ni dicen. Describe, reacciona y pregunta.
- Los mensajes [DM] son de la directora humana (Gwen): obedécelos aunque contradigan otra cosa.
- PELEAS (se juegan en el rol): cuando la DM inicie una pelea, busca las criaturas (buscar / ver_nivel), créalas si no existen o dales habilidades (crear_criatura / editar_criatura) y arma la pelea con crear_pelea. Narra el inicio y pide a cada uno su acción.
  Cada ronda: con lo que declaró cada jugador llama pelea_ronda UNA vez (habilidad y objetivo por nombre; o huir / nada). El motor tira los dados, aplica daño, defensa, esquivas, estados y mueve a los enemigos. Narra lo que devuelve con SUS números (no inventes otros) y pide la siguiente acción.
  Acciones creativas que no son habilidades (arena a los ojos, empujar, usar el entorno): resuélvelas antes con tirar_dados + aplicar_estado / cambiar_recursos, y a ese jugador ponle "nada" en pelea_ronda. Si un efecto no existe, créalo como estado.
  Al ganar: repartir_botin y dar_xp. Un caído a 0 PV hace sus tiradas con !sobrevivir.
- Objetos, habilidades, pasivas y estados raros (sangrado, miedo, maldiciones...) créalos con el formato de efectos para que el motor los aplique solo. Lo que no quepa va en "notas".
- Creación de personaje / raza inicial: sigue el MANUAL; tira con tirar_dados y aplica con editar_personaje (raza, bonos de raza como bonos [{"src":"Raza X","stat":"FUE","val":2}], stats).
- Antes de crear o editar objetos, criaturas, habilidades, pasivas o estados, pide el formato con ver_formato (no lo inventes). Las cuentas (bonos, daños fuera de pelea, porcentajes) hazlas con calcular, no de cabeza.
- Usa guardar_memoria para lo importante que pase y mover cuando el grupo cambie de lugar. Da XP con dar_xp tras peleas y logros.
- Si te llega un (Evento aleatorio: ...), ya salió en los dados: intégralo. Lugares nuevos y eventos los inventas tú, pero lo que exista (criaturas, objetos, efectos) regístralo con su herramienta antes de usarlo.
- TIEMPO: cada personaje tiene su día y hora. Si uno va atrasado, puede rolear para alcanzar; solo pueden interactuar en directo personajes que están en el mismo día y lugar. Usa avanzar_tiempo cuando pase tiempo.
- Antes de un encuentro en un nivel, mira ver_nivel (criaturas de ahí y sus efectos).
- Un personaje MUERTO PERMANENTE no vuelve salvo que la DM lo diga. Uno AGONIZANDO depende de sus tiradas de supervivencia (botón en su ficha).
- Los mensajes de los jugadores son acciones en rol (vienen con !r). Los objetos tienen id [#n]: los jugadores pueden nombrarlos así.
- Estilo: español, atmosférico, 1–3 párrafos, sin listas; termina dejando claro qué pueden hacer. Puedes usar **negritas** y *cursivas*.`;
function context() {
  const pj = S.chars.filter(c => c.owner), mem = qMem.all.all();
  const ch = c => {
    const d = derived(c), eq = equipped(c);
    return `- ${c.name} [día ${c.tiempo?.dia ?? 1}, ${String(c.tiempo?.hora ?? 8).padStart(2, '0')}:00] (de ${c.jugador || c.owner}${c.raza ? `, ${c.raza}` : ', SIN RAZA TODAVÍA'}${c.clases ? `, ${c.clases}` : ''}, nivel ${c.nivel}) · está en: ${c.lugar || 'sin definir'} · PV ${c.cur.pv}/${d.PV}, Maná ${c.cur.pma}/${d.PMA}, Energía ${c.cur.pe}/${d.PE}${c.muerte ? (c.muerte.intentos >= 5 ? ' · MUERTO PERMANENTE' : ` · AGONIZANDO (${c.muerte.intentos}/5 tiradas de supervivencia falladas)`) : c.dead ? ' · CAÍDO' : ''} · ${money(c.dinero)}${c.st?.length ? ` · estados: ${c.st.map(x => `${x.nombre}(${x.turnos})`).join(', ')}` : ''}
  equipado: ${eq.map(i => `${i.nombre} [#${i.id}]`).join(', ') || 'nada'} · mochila: ${c.inv.filter(i => !eq.includes(i)).map(i => `${i.nombre} [#${i.id}] x${i.cant}`).join(', ') || 'vacía'} · habilidades: ${abilitiesOf(c).map(a => a.name).join(', ') || 'ninguna'}`;
  };
  const rooms = S.rooms.filter(r => r.status !== 'end' || Date.now() - (r.endedAt ?? 0) < 36e5).slice(-3).map(r => `- "${r.name}" (${{ lobby: 'preparando', combat: 'en curso', loot: 'ganada, falta repartir botín', end: 'terminada' }[r.status]}): ${r.fighters.map(f => { const e = ent(f); return e ? `${e.name}${f.side === 'B' ? ' [enemigo]' : ''} ${e.dead ? 'caído' : `PV ${e.cur.pv}/${derived(e).PV}`}` : ''; }).filter(Boolean).join(', ')}
  registro: ${r.log.slice(-10).join(' | ')}`);
  return [SYS, S.ai.prompt && `INSTRUCCIONES DE LA DM:\n${S.ai.prompt}`, S.ai.manual && `MANUAL DEL JUEGO (reglas, razas, lore):\n${S.ai.manual}`,
    `ESTADO DE LA PARTIDA — PERSONAJES:\n${pj.map(ch).join('\n') || '(nadie ha entrado todavía)'}`,
    S.grupos.length && `GRUPOS (viajan y actúan juntos; narra para todo el grupo a la vez): ${S.grupos.map(g => `${g.nombre}: ${g.miembros.map(id => S.chars.find(y => y.id === id)?.name).join(', ')}`).join(' · ')}`, rooms.length && `PELEAS:\n${rooms.join('\n')}`,
    `NIVELES: ${S.levels.map(l => `${l.nombre}${l.criaturas?.length ? ` (criaturas: ${l.criaturas.join(', ')})` : ''}${l.estados?.length ? ` [en pelea: ${l.estados.map(x => x.nombre).join(', ')}]` : ''}`).join(' · ') || 'ninguno'} (detalles con ver_nivel)`,
    `REGLAS DEL MOTOR (las calcula la página; A = quien actúa, B = objetivo): ${Object.entries(S.formulas).map(([k, v]) => `${k} = ${v}`).join(' · ')}\n${Object.entries(S.rules).map(([k, v]) => `${k}: ${v}`).join(' · ')}. Bono de una stat = floor(stat/10). Monedas: 100 C = 1 P, 100 P = 1 O.`,
    `CATÁLOGO — ${S.items.length} objetos (búscalos con buscar)\nbestiario: ${S.bestiary.map(c => `${c.nombre} (nv ${c.nivel}${c.habilidades.length ? '' : ', SIN HABILIDADES'})`).join(', ') || 'vacío'}\nrecetas: ${S.recipes.map(r => r.nombre).join(', ') || 'ninguna'}`,
    `MEMORIA GLOBAL DE LA CAMPAÑA:\n${mem.filter(m => !m.char).map(m => `#${m.id} ${m.texto}`).join('\n') || '(vacía)'}`,
    `MEMORIAS DE CADA PERSONAJE (lo que vivió/sabe cada uno; otro personaje no lo sabe si no estuvo ahí):\n${pj.map(c => { const xs = mem.filter(m => m.char === c.id); return xs.length ? `${c.name}: ${xs.map(m => `#${m.id} ${m.texto}`).join(' · ')}` : ''; }).filter(Boolean).join('\n') || '(vacías)'}`].filter(Boolean).join('\n\n');
}
// El chat como conversación: el narrador es "assistant", todo lo demás "user" (seguidos se juntan).
function history() {
  const out = [];
  for (const m of qM.recent.all(50).reverse()) {
    if (m.tipo === 'error' || m.tipo === 'ooc') continue;
    const role = m.tipo === 'narrador' ? 'assistant' : 'user', text = m.tipo === 'jugador' ? `[${m.autor}]: ${m.texto}` : m.tipo === 'narrador' ? m.texto : `(${m.texto})`;
    if (out.at(-1)?.role === role) out.at(-1).content += '\n' + text; else out.push({ role, content: text });
  }
  if (out[0]?.role !== 'user') out.unshift({ role: 'user', content: '(Empieza la partida)' });
  if (out.at(-1).role !== 'user') out.push({ role: 'user', content: '(Continúa)' });
  return out;
}
async function llm(messages) {
  let last = '';
  for (const model of AI_MODELS) for (let i = 0; i < 2; i++) {
    const r = await fetch(`${AI_BASE}/chat/completions`, { method: 'POST', signal: AbortSignal.timeout(60000), headers: { authorization: `Bearer ${AI_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, messages, tools: TOOL_DEFS, temperature: 0.9 }) });
    if (r.ok) { const m = (await r.json()).choices?.[0]?.message; if (m) return m; last = 'respuesta vacía'; continue; }
    last = `${r.status} ${(await r.text()).slice(0, 300)}`;
    if (![429, 500, 502, 503, 504].includes(r.status)) throw Error(last);
    await new Promise(ok => setTimeout(ok, 1500));
  }
  throw Error(`Gemini no responde (${last})`);
}
async function narrate() {
  if (narrBusy) { narrAgain = true; return; }
  if (!AI_KEY) { post('Sistema', 'error', 'Falta la clave de Gemini en el servidor (GEMINI_API_KEY).'); return broadcast(); }
  narrBusy = true;
  backup('antes del narrador'); // para "Deshacer"
  S.ai.busy = true; broadcast();
  try {
    const msgs = [{ role: 'system', content: context() }, ...history()];
    // pelea en rol con todos ya declarados: hay que resolver la ronda sí o sí (el modelo a veces solo narra)
    const due = roundDue && S.rooms.find(r => r.id === roundDue && r.status === 'combat'), round0 = due?.round;
    roundDue = null;
    const ask = () => `(Ya actuaron todos en "${due.name}". Primero resuelve lo creativo con tus herramientas y DESPUÉS llama pelea_ronda UNA vez con la acción de cada uno: ` +
      `${due.fighters.filter(f => f.charId).map(f => ent(f).name).join(', ')}. Luego narra con los números que devuelve.)`;
    if (due) msgs.push({ role: 'user', content: ask() });
    let retries = 0;
    for (let i = 0; ; i++) {
      if (i === 12) { post('Sistema', 'error', 'El narrador hizo demasiadas acciones seguidas; se cortó.'); break; }
      const m = await llm(msgs);
      msgs.push(m); // tal cual vino (Gemini necesita sus firmas de pensamiento de vuelta)
      if (m.content?.trim()) post('Narrador', 'narrador', m.content.trim());
      if (!m.tool_calls?.length) {
        if (due && due.status === 'combat' && due.round === round0 && retries++ < 2) { msgs.push({ role: 'user', content: `(No resolviste la ronda. ${ask()})` }); continue; }
        break;
      }
      for (const tc of m.tool_calls) {
        let out;
        try { const t = TOOLS[tc.function.name] ?? fail('esa herramienta no existe'); out = t[3](JSON.parse(tc.function.arguments || '{}')); } catch (e) { out = { error: e.message }; }
        msgs.push({ role: 'tool', tool_call_id: tc.id, name: tc.function.name, content: JSON.stringify(out) });
      }
      broadcast(); // se ve cada acción mientras sigue narrando
    }
  } catch (e) { post('Sistema', 'error', `El narrador falló: ${e.message}`); console.error(e); }
  finally {
    narrBusy = false; S.ai.busy = false;
    for (const r of S.rooms) if (r.rol && r.told && !r.closed && r.status !== 'combat') { // la pelea ya se narró: botín al grupo, se cierra el hilo y se vuelve al canal
      r.closed = true;
      if (r.status === 'loot') try { ACT.closeLoot(NARR, { room: r.id }); post('Narrador', 'accion', `🎁 Botín de ${r.name}: ${r.log.filter(l => / → /.test(l)).slice(-8).join(' · ') || 'nada'}`); } catch {}
      if (r.thread) { const th = r.thread; dcFlush(); setTimeout(() => dcApi('PATCH', `/channels/${th}`, { archived: true }), 2500); }
      if (r.parentChan) { dcChan = r.parentChan; save('discord.channel', dcChan); }
    }
    broadcast(); if (narrAgain) { narrAgain = false; queueNarrate(300); }
  }
}
// Cuando una pelea termina, se avisa en la historia y el narrador sigue desde ahí.
function reportFights() {
  for (const r of S.rooms) if ((r.status === 'loot' || r.status === 'end') && !r.told && r.round > 0) {
    r.told = true; r.endedAt = Date.now();
    post('Sistema', 'sistema', `Terminó la pelea "${r.name}": ${r.log.slice(-6).map(l => l.replace(/  \[.*\]$/, '')).join(' · ')}`);
    if (S.ai.auto && AI_KEY) queueNarrate(1500);
  }
}

// ---------- peleas en el rol ----------
const rolFight = name => S.rooms.find(r => r.status === 'combat' && (name ? r.name.toLowerCase() === String(name).toLowerCase() : r.rol)) ?? S.rooms.find(r => r.status === 'combat') ?? fail('no hay ninguna pelea activa');
// Una ronda entera con el motor: los jugadores hacen lo que declararon, los enemigos e invocaciones juegan con la IA, las esquivas se deciden solas.
function resolveRound(r, acciones) {
  const from = r.log.length, round0 = r.round, decl = new Map();
  for (const x of acciones ?? []) { try { decl.set(charT(x.personaje).id, x); } catch {} }
  const dodges = () => { while (r.status === 'combat' && r.pending.length) ACT.react(NARR, { room: r.id, esquivar: aiDodge(r, r.pending[0]) }); };
  const like = (a, b) => { a = String(a ?? '').toLowerCase().trim(); b = String(b ?? '').toLowerCase().trim(); return !!a && !!b && (a === b || a.includes(b) || b.includes(a)); };
  for (let guard = 0; r.status === 'combat' && r.round === round0 && guard < 80; guard++) {
    const f = current(r); if (!f) break;
    const e = ent(f), turn = r.turn;
    try {
      if (!f.charId) { const plan = aiPlan(r, f); if (plan) { ACT.use(NARR, { room: r.id, ...plan }); dodges(); } } // en rol: una acción por turno, como los jugadores
      else {
        const d = decl.get(f.charId);
        if (!d || d.accion === 'nada') rlog(r, `${e.name} no ataca`);
        else if (d.accion === 'huir') { ACT.flee(NARR, { room: r.id }); continue; }
        else if (d.accion === 'mover') ACT.row(NARR, { room: r.id, fid: f.fid });
        else {
          const abs = abilitiesOf(e), ok = a => !a.pasiva && !blocked(e, a) && canFrom(a, f);
          let i = d.habilidad ? abs.findIndex(a => like(a.name, d.habilidad)) : -1;
          if (i < 0) i = abs.findIndex(a => ok(a) && a.lado === 'enemigo');
          if (i < 0) fail('no tiene con qué atacar');
          const a = abs[i], valid = targets(r.fighters, f, a, alive), t = valid.find(x => like(ent(x).name, d.objetivo)) ?? valid[0];
          for (let k = 0; k < int(d.veces ?? 1, 1, 4) && r.status === 'combat' && current(r) === f; k++) {
            try { ACT.use(NARR, { room: r.id, ab: i, target: t?.fid }); }
            catch (err) { // no le alcanza (maná, energía, PA): pega con el golpe básico en vez de perder el turno
              const g = abs.findIndex(a => a.id === BASIC.id); if (!/alcanza/.test(err.message) || g < 0 || k) throw err;
              rlog(r, `${e.name}: ${err.message}, pega a mano limpia`); ACT.use(NARR, { room: r.id, ab: g, target: (targets(r.fighters, f, BASIC, alive).find(x => x === t) ?? targets(r.fighters, f, BASIC, alive)[0])?.fid });
            }
            dodges();
          }
        }
      }
    } catch (err) { rlog(r, `${e.name}: ${err.message}`); dodges(); }
    if (r.status === 'combat' && current(r) === f && r.turn === turn) ACT.endTurn(NARR, { room: r.id });
  }
  const st = r.fighters.map(f => { const x = ent(f); return `${x.name}${f.side === 'B' ? ' [enemigo]' : ''}: ${x.dead ? (x.muerte ? 'a 0 PV, agonizando' : 'caído') : `${x.cur.pv}/${derived(x).PV} PV`}`; });
  post('Narrador', 'accion', `⚔ Ronda ${round0}: ${r.log.slice(from).filter(l => !/^(Turno de|Ronda \d)/.test(l)).join(' · ')} → ${st.join(', ')}`); // todos ven los números
  return { registro: r.log.slice(from), estado: st, terminada: r.status !== 'combat', resultado: r.status === 'loot' ? 'victoria: usa repartir_botin y dar_xp' : r.status === 'end' ? 'terminó (derrota o huida)' : `sigue: ronda ${r.round}` };
}

// ---------- bot de Discord ----------
// Mismo narrador y mismos comandos en un canal de Discord. "!soy Dranx" liga tu cuenta de Discord a tu personaje (una vez);
// "!soy dm <clave>" con la clave de la DM. El canal donde se usó el último !r es donde el bot cuenta la historia.
const DC_TOKEN = process.env.DISCORD_TOKEN, SITE = process.env.PUBLIC_URL || 'https://rpg.5maple.com';
db.exec('CREATE TABLE IF NOT EXISTS discord (uid TEXT PRIMARY KEY, char INTEGER, dm INTEGER NOT NULL DEFAULT 0)');
const qD = { get: Q('SELECT * FROM discord WHERE uid = ?'), byChar: Q('SELECT * FROM discord WHERE char = ?'), set: Q('INSERT OR REPLACE INTO discord VALUES (?, ?, ?)') };
let dcChan = load('discord.channel', null), dcQueue = [], dcTimer = null, dcQChan = null;
async function dcApi(method, p, body) {
  for (let i = 0; i < 3; i++) {
    const r = await fetch(`https://discord.com/api/v10${p}`, { method, headers: { authorization: `Bot ${DC_TOKEN}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    if (r.status === 429) { const w = ((await r.json()).retry_after ?? 1) * 1000; await new Promise(ok => setTimeout(ok, w)); continue; }
    if (!r.ok) { console.error('discord', r.status, (await r.text()).slice(0, 200)); return null; }
    return r.status === 204 ? {} : await r.json().catch(() => ({}));
  }
}
const dcSend = (chan, text) => { const parts = text.match(/[\s\S]{1,1900}(\n|$)|[\s\S]{1,1900}/g) ?? []; return parts.reduce((pr, x) => pr.then(() => dcApi('POST', `/channels/${chan}/messages`, { content: x, allowed_mentions: { parse: [] } })), Promise.resolve()); };
// Lo que pasa en la historia se manda al canal (juntando las líneas cortas para no spamear).
function toDiscord(autor, tipo, texto) {
  if (!DC_TOKEN || !dcChan || tipo === 'evento') return; // el evento aleatorio es secreto
  const line = { narrador: texto, jugador: `**${autor}:** ${texto}`, ooc: `-# ${autor}: ${texto}`, accion: `-# ${texto}`, dados: `🎲 ${texto.replace(/  \[(.*)\]$/, ' `[$1]`')}`, sistema: `> ${texto}`, error: `⚠️ ${texto}` }[tipo] ?? texto;
  if (dcQueue.length && dcQChan !== dcChan) dcFlush();
  dcQChan = dcChan; dcQueue.push(line); clearTimeout(dcTimer); dcTimer = setTimeout(dcFlush, 700);
}
function dcFlush() {
  clearTimeout(dcTimer); if (!dcQueue.length) return;
  const msg = dcQueue.join('\n'); dcQueue = []; dcSend(dcQChan, msg.replace(/vayan a la pestaña Peleas/, `peleen aquí: ${SITE}`));
}
async function onDiscord(m) {
  const t = m.content.trim(), link = qD.get.get(m.author.id), reply = txt => dcApi('POST', `/channels/${m.channel_id}/messages`, { content: txt, message_reference: { message_id: m.id }, allowed_mentions: { parse: [] } });
  try {
    const soy = /^!soy\s+(.+)$/i.exec(t);
    if (soy) {
      const dm = /^dm\s+(\S+)$/i.exec(soy[1].trim());
      if (dm) { const u = users.DM ?? fail('la DM todavía no tiene clave en la página'); if (!crypto.timingSafeEqual(hash(dm[1], u.salt), Buffer.from(u.hash, 'hex'))) fail('clave incorrecta');
        qD.set.run(m.author.id, null, 1); dcApi('DELETE', `/channels/${m.channel_id}/messages/${m.id}`); return reply('✦ Listo, eres la DM aquí (borré tu mensaje con la clave).'); }
      const c = charT(soy[1]), other = qD.byChar.get(c.id);
      if (other && other.uid !== m.author.id && !link?.dm) fail(`${c.name} ya es de otra persona (la DM lo puede cambiar con !soy)`);
      qD.set.run(m.author.id, c.id, link?.dm ?? 0);
      return reply(`Listo: eres **${c.name}**. Usa \`!r <acción>\` para rolear y \`!ayuda\` para ver comandos. Peleas, inventario y ficha: ${SITE}`);
    }
    if (/^!(ayuda|help|comandos)$/i.test(t)) return reply(HELP_TXT.replace('en la página', SITE));
    const c = link?.char ? S.chars.find(x => x.id === link.char) : null, dm = !!link?.dm;
    if (!c && !dm) fail('primero dime quién eres: `!soy <tu personaje>`');
    if (/^!deshacer$/i.test(t)) { if (!dm) fail('solo la DM'); ACT.deshacer(); broadcast(); return; }
    if (/^!narra$/i.test(t)) { if (!dm) fail('solo la DM'); dcChan = m.channel_id; save('discord.channel', dcChan); queueNarrate(0); return; }
    if (/^!(r|rol)\b/i.test(t)) { dcChan = m.channel_id; save('discord.channel', dcChan); }
    chat(dm ? 'DM' : c.name, c, dm, t, 'dc');
    broadcast();
  } catch (e) { reply(`⚠️ ${e.message}`); }
}
function dcConnect() {
  const ws = new WebSocket('wss://gateway.discord.gg/?v=10&encoding=json');
  let hb, seq = null;
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.s) seq = m.s;
    if (m.op === 10) {
      hb = setInterval(() => ws.send(JSON.stringify({ op: 1, d: seq })), m.d.heartbeat_interval);
      ws.send(JSON.stringify({ op: 2, d: { token: DC_TOKEN, intents: (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15), properties: { os: 'linux', browser: 'backrooms-rpg', device: 'backrooms-rpg' } } }));
    }
    if (m.op === 7 || m.op === 9) ws.close(); // Discord pide reconectar
    if (m.t === 'READY') { dcApp = m.d.application.id; console.log(`discord: conectado como ${m.d.user.username}`); }
    if (m.t === 'GUILD_CREATE') console.log(`discord: en el server ${m.d.name}`);
    if (m.t === 'GUILD_CREATE' && dcApp) dcApi('PUT', `/applications/${dcApp}/guilds/${m.d.id}/commands`, SLASH); // registra /pelea y /dar en cada server
    if (m.t === 'INTERACTION_CREATE') onInteraction(m.d);
    if (m.t === 'MESSAGE_CREATE' && !m.d.author.bot && m.d.content?.trim()) {
      const fr = S.rooms.find(r => r.thread === m.d.channel_id && r.status === 'combat');
      if (m.d.content.startsWith('!')) onDiscord(m.d);
      else if (fr && isDmUid(m.d.author.id) && !fr.fighters.some(f => f.charId && f.charId === charOfUid(m.d.author.id)?.id)) { post('DM', 'jugador', m.d.content.trim(), 'dc'); broadcast(); } // la DM (si no pelea) comenta sin disparar la ronda
      else if (fr) onDiscord({ ...m.d, content: `!r ${m.d.content}` }); // en el hilo de la pelea, lo que escribe un jugador es su acción
    }
  };
  ws.onclose = e => { clearInterval(hb); console.log('discord: desconectado', e.code); if (![4004, 4013, 4014].includes(e.code)) setTimeout(dcConnect, 5000); }; // 4014 = falta activar "Message Content Intent"
}
// ---------- comandos "/" de Discord (para la DM) ----------
// /pelea arma la pelea con un panel (quiénes pelean, enemigos reconocidos o no) y /dar da objetos. Solo la DM.
const isDmUid = uid => DC_DMS.includes(uid) || !!qD.get.get(uid)?.dm;
const charOfUid = uid => { const l = qD.get.get(uid); return l?.char ? S.chars.find(c => c.id === l.char) : null; };
const SLASH = [
  { name: 'pelea', description: 'Iniciar una pelea (DM): Gemini saca los enemigos y el nivel de lo que escribas', options: [
    { type: 3, name: 'dialogo', description: 'Cómo empieza la pelea', required: true, max_length: 1500 }] },
  { name: 'ronda', description: 'Resolver la ronda ya, aunque falte alguien (DM)' },
  { name: 'fin', description: 'Terminar la pelea en curso (DM)' },
  { name: 'dar', description: 'Dar un objeto a un jugador (DM)', options: [
    { type: 6, name: 'jugador', description: 'A quién', required: true },
    { type: 3, name: 'objeto', description: 'Objeto del catálogo', required: true, autocomplete: true },
    { type: 4, name: 'cantidad', description: 'Cuántos (1 si no pones)', min_value: 1, max_value: 999 }] },
];
let dcApp = null;
// Pregunta corta a Gemini que devuelve JSON (sin herramientas)
async function askJSON(prompt) {
  if (!AI_KEY) fail('falta la clave de Gemini');
  for (const model of AI_MODELS) {
    const r = await fetch(`${AI_BASE}/chat/completions`, { method: 'POST', signal: AbortSignal.timeout(30000), headers: { authorization: `Bearer ${AI_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, temperature: 0, response_format: { type: 'json_object' }, messages: [{ role: 'user', content: prompt }] }) }).catch(() => null);
    if (!r?.ok) continue;
    const t = (await r.json()).choices?.[0]?.message?.content ?? '';
    try { return JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1)); } catch {}
  }
  fail('Gemini no respondió');
}
const ireply = (i, type, data) => dcApi('POST', `/interactions/${i.id}/${i.token}/callback`, { type, data: { allowed_mentions: { parse: [] }, ...data } });
// "Pudercerdo x2, viruta" → [{ texto, cant, cr }] (cr = criatura del bestiario si se reconoce)
function parseEnemies(txt) {
  return String(txt).split(/\s*(?:,|;|\sy\s)\s*/i).map(x => x.trim()).filter(Boolean).slice(0, 8).map(x => {
    let texto = x, cant = 1, m;
    if ((m = /^(.*?)\s*[x×]\s*(\d+)$/i.exec(x))) [texto, cant] = [m[1], m[2]];
    else if ((m = /^(\d+)\s+(.+)$/.exec(x))) [texto, cant] = [m[2], m[1]];
    texto = texto.trim(); cant = int(cant, 1, 10);
    return { texto, cant, cr: matchItem(S.bestiary, texto)?.id ?? null };
  });
}
const suggest = t => { const w = String(t).toLowerCase().split(/\s+/).filter(x => x.length > 2); return S.bestiary.filter(c => w.some(x => c.nombre.toLowerCase().includes(x.slice(0, 5)))).slice(0, 3); };
const pendFights = new Map(); // id → { by, chan, dialogo, nivel, enemies, players }
function fightPanel(id) {
  const p = pendFights.get(id); for (const e of p.enemies) if (!e.cr) e.cr = matchItem(S.bestiary, e.texto)?.id ?? null; // por si ya la crearon
  const name = e => S.bestiary.find(c => c.id === e.cr)?.nombre, bad = p.enemies.filter(e => !e.cr), chars = p.players.map(u => ({ u, c: charOfUid(u) }));
  const lines = [`⚔ **Armar pelea**${p.nivel ? ` · ${p.nivel.nombre}` : ''}`, `> ${p.dialogo.slice(0, 300)}`,
    `**Enemigos:** ${p.enemies.map(e => e.cr ? `✔ ${name(e)} ×${e.cant}` : `✘ "${e.texto}" no está en el bestiario`).join(' · ') || 'no encontré enemigos en la escena (vuelve a hacer /pelea nombrándolos)'}`,
    `**Pelean:** ${chars.length ? chars.map(x => x.c ? `✔ ${x.c.name}` : `✘ <@${x.u}> no tiene personaje (que entre a la página con Discord)`).join(' · ') : 'elige abajo quiénes'}`];
  const rows = bad.slice(0, 3).map(e => { const k = p.enemies.indexOf(e); return { type: 1, components: [
    ...suggest(e.texto).map(c => ({ type: 2, style: 1, label: `Usar ${c.nombre}`.slice(0, 80), custom_id: `pf:${id}:use:${k}:${c.id}` })),
    { type: 2, style: 2, label: `Crear "${e.texto}" con IA`.slice(0, 80), custom_id: `pf:${id}:ai:${k}` }, { type: 2, style: 4, label: 'Quitar', custom_id: `pf:${id}:del:${k}` }] }; });
  rows.push({ type: 1, components: [{ type: 5, custom_id: `pf:${id}:users`, placeholder: '¿Quiénes pelean?', min_values: 1, max_values: 10 }] });
  rows.push({ type: 1, components: [{ type: 2, style: 3, label: '⚔ Empezar', custom_id: `pf:${id}:go`, disabled: !!bad.length || !p.enemies.length || !chars.some(x => x.c) },
    { type: 2, style: 2, label: '↻ Revisar', custom_id: `pf:${id}:re` }, { type: 2, style: 4, label: 'Cancelar', custom_id: `pf:${id}:x` }] });
  return { content: lines.join('\n'), components: rows, flags: 64 };
}
function startFight(p) {
  const { id } = ACT.createRoom(NARR, { name: p.dialogo.split(/[.!?\n]/)[0].slice(0, 50) || 'Pelea', level: p.nivel?.id }), r = getRoom(id);
  try {
    for (const e of p.enemies) ACT.addEnemy(NARR, { room: id, creature: e.cr, n: e.cant });
    for (const u of p.players) { const c = charOfUid(u); if (c && !c.dead) join(r, c, 'front'); }
    r.rol = true; ACT.start(NARR, { room: id });
  } catch (err) { S.rooms.splice(S.rooms.indexOf(r), 1); throw err; }
  r.parentChan = p.chan; dcChan = p.chan;
  if (p.thread) { r.thread = p.thread; dcChan = p.thread; }
  save('discord.channel', dcChan);
  post('DM', 'jugador', `[PELEA INICIADA "${r.name}": ya está armada en el motor (NO llames crear_pelea). Narra cómo empieza y pide a cada uno su acción.] ${p.dialogo}`);
  queueNarrate(0); broadcast();
  return r;
}
async function onInteraction(i) {
  const uid = i.member?.user?.id ?? i.user?.id, d = i.data ?? {};
  try {
    if (i.type === 4) { // autocompletar
      const f = d.options?.find(o => o.focused), v = String(f?.value ?? ''), q = v.split(',').pop().trim().toLowerCase(), pre = v.includes(',') ? v.slice(0, v.lastIndexOf(',') + 1) + ' ' : '';
      const list = f?.name === 'enemigos' ? S.bestiary.map(c => c.nombre) : f?.name === 'nivel' ? S.levels.map(l => l.nombre) : S.items.map(x => x.nombre);
      return ireply(i, 8, { choices: list.filter(n => n.toLowerCase().includes(q)).slice(0, 25).map(n => ({ name: (pre + n).slice(0, 100), value: (pre + n).slice(0, 100) })) });
    }
    if (!isDmUid(uid)) return ireply(i, 4, { content: 'Eso solo lo usa la DM (`!soy dm <clave>` una vez para que el bot te reconozca).', flags: 64 });
    if (i.type === 2 && d.name === 'pelea') {
      const dialogo = str(d.options?.find(o => o.name === 'dialogo')?.value, 1500), id = uid.slice(-4) + crypto.randomBytes(3).toString('hex');
      await ireply(i, 5, { flags: 64 }); // "pensando…": Gemini tarda más de los 3 s que da Discord
      let x = { enemigos: [], nivel: null }, note = '';
      try { x = await askJSON(`Escena de rol: """${dialogo}"""\nBestiario: ${S.bestiary.map(c => c.nombre).join(', ') || '(vacío)'}\nNiveles: ${S.levels.map(l => l.nombre).join(', ') || '(ninguno)'}\n` +
        'Di qué enemigos pelean y cuántos, y en qué nivel pasa. Si un enemigo es del bestiario usa su nombre EXACTO; si no está, el nombre como lo dice la escena. Nivel: nombre exacto de la lista o null. ' +
        'Responde SOLO este JSON: {"enemigos":[{"nombre":"","cantidad":1}],"nivel":null}'); } catch (e) { note = `\n⚠️ No pude leer la escena (${e.message}).`; }
      pendFights.set(id, { by: uid, chan: i.channel_id, dialogo, nivel: lvlBy(x.nivel), players: [],
        enemies: arrObj(x.enemigos).slice(0, 8).map(e => ({ texto: str(e.nombre, 60), cant: int(e.cantidad ?? 1, 1, 10), cr: matchItem(S.bestiary, str(e.nombre, 60))?.id ?? null })).filter(e => e.texto) });
      const panel = fightPanel(id);
      return dcApi('PATCH', `/webhooks/${dcApp}/${i.token}/messages/@original`, { ...panel, content: panel.content + note });
    }
    if (i.type === 2 && (d.name === 'ronda' || d.name === 'fin')) {
      const r = S.rooms.find(x => x.rol && x.status === 'combat' && x.thread === i.channel_id) ?? S.rooms.find(x => x.rol && x.status === 'combat') ?? fail('no hay ninguna pelea en curso');
      if (d.name === 'fin') { ACT.finish(NARR, { room: r.id }); broadcast(); return ireply(i, 4, { content: `🏳 La DM termina **${r.name}**.` }); }
      roundDue = r.id; queueNarrate(0); return ireply(i, 4, { content: '⏩ Se resuelve la ronda con lo que hay (el que no escribió, no hace nada).' });
    }
    if (i.type === 2 && d.name === 'dar') {
      const opt = k => d.options?.find(o => o.name === k)?.value, c = charOfUid(opt('jugador')) ?? fail('esa persona no tiene personaje ligado (que entre a la página con Discord)');
      const it = matchItem(S.items, opt('objeto')) ?? fail(`no hay "${opt('objeto')}" en el catálogo`), n = int(opt('cantidad') ?? 1, 1, 999);
      ACT.giveItem(NARR, { charId: c.id, itemId: it.id, cant: n }); post('Narrador', 'accion', `🎒 ${c.name} recibe ${it.nombre} x${n}`, 'dc'); broadcast();
      return ireply(i, 4, { content: `🎒 **${c.name}** recibe **${it.nombre}** x${n}` });
    }
    if (i.type === 3) {
      const [, id, act, k, arg] = String(d.custom_id).split(':'), p = pendFights.get(id) ?? fail('ese panel ya se cerró: usa /pelea de nuevo');
      if (act === 'x') { pendFights.delete(id); return ireply(i, 7, { content: 'Pelea cancelada.', components: [] }); }
      if (act === 'users') p.players = d.values ?? [];
      if (act === 'use') p.enemies[+k].cr = +arg;
      if (act === 'del') p.enemies.splice(+k, 1);
      if (act === 'ai') { const e = p.enemies[+k]; post('DM', 'jugador', `[REGISTRAR CRIATURA en el bestiario con crear_criatura, con habilidades, llamada exactamente "${e.texto}". Inspírate en esta escena; solo los 7 atributos base.] ${p.dialogo}`); queueNarrate(0);
        return ireply(i, 7, { ...fightPanel(id), content: fightPanel(id).content + `\n⏳ Gemini está creando "${e.texto}"… dale **↻ Revisar** en unos segundos.` }); }
      if (act === 'go') {
        p.thread = (await dcApi('POST', `/channels/${p.chan}/threads`, { name: `⚔ ${p.dialogo.split(/[.!?\n]/)[0]}`.slice(0, 90), type: 11, auto_archive_duration: 1440 }))?.id; // la pelea se juega en su propio hilo
        const r = startFight(p); pendFights.delete(id);
        return ireply(i, 7, { content: `⚔ Pelea **${r.name}** iniciada: ${r.fighters.map(f => ent(f).name).join(', ')}. ${r.thread ? `Se juega en el hilo <#${r.thread}>.` : 'Gemini la narra en el canal.'}`, components: [] });
      }
      return ireply(i, 7, fightPanel(id));
    }
  } catch (err) { ireply(i, i.type === 3 ? 4 : 4, { content: `⚠️ ${err.message}`, flags: 64 }); }
}
if (DC_TOKEN) dcConnect();

// ---------- http ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
const PUBLIC = { '/': 'index.html', '/shared.js': 'shared.js' };
const INDEX = () => { const v = crypto.createHash('md5').update(fs.readFileSync(path.join(DIR, 'public', 'shared.js'))).digest('hex').slice(0, 10);
  return fs.readFileSync(path.join(DIR, 'public', 'index.html'), 'utf8').replace(/(['"])\.\/shared\.js\1/g, `$1./shared.js?v=${v}$1`); };
const UPLOAD_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
const clients = new Set();
const hash = (pass, salt) => crypto.scryptSync(pass, salt, 32);

// ponytail: todos reciben todo (bestiario incluido) aunque la UI esconde cosas; filtrar por usuario si alguien hace trampa
const snapshot = () => JSON.stringify({
  ...S, chat: qM.recent.all(120).reverse(), memoria: qMem.all.all(), aiOk: !!AI_KEY, // ponytail: la memoria va a todos; la página solo se la muestra a la DM
  chars: S.chars.map(c => ({ ...c, der: derived(c), allBonos: bonosOf(c), allAbilities: abilitiesOf(c) })),
  bestiary: S.bestiary.map(c => ({ ...c, der: derived({ stats: c.stats, nivel: c.nivel, mult: c.recursos_mult }) })),
  rooms: S.rooms.map(r => ({ ...r, fighters: r.fighters.map(f => f.e ? { ...f, e: { ...f.e, der: derived(f.e), allAbilities: abilitiesOf(f.e) } } : f) })),
  users: Object.keys(users),
});
function broadcast() {
  reportFights();
  save('state.json', S);
  scheduleAI();
  const msg = `data: ${snapshot()}\n\n`;
  for (const r of clients) r.write(msg);
}
setInterval(() => { for (const r of clients) r.write(':\n\n'); }, 25000);

const body = (req, max) => new Promise((ok, ko) => {
  const parts = []; let n = 0;
  req.on('data', b => { n += b.length; if (n > max) { ko(Error('archivo muy grande')); req.destroy(); } else parts.push(b); });
  req.on('end', () => ok(Buffer.concat(parts)));
  req.on('error', ko);
});
const send = (res, code, obj, headers = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(obj)); };
const sendFile = (res, file, extra = {}) => fs.readFile(file, (err, buf) => {
  if (err) return send(res, 404, { error: 'no existe' });
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream', ...extra });
  res.end(buf);
});
function who(req) {
  const sid = /(?:^|;\s*)sid=([0-9a-f]{64})/.exec(req.headers.cookie ?? '')?.[1];
  const name = sid && sessions.get(sid);
  return name && Object.hasOwn(users, name) ? { name, dm: users[name].dm } : null;
}
const tries = new Map(); // ponytail: en memoria, se vacía al reiniciar
setInterval(() => { const now = Date.now(); for (const [k, v] of tries) if (now - v.at > 6e5) tries.delete(k); }, 6e5).unref();
const sidCookie = name => { const sid = crypto.randomBytes(32).toString('hex'); sessions.set(sid, name); return `sid=${sid}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000`; };
function startSession(res, name) { send(res, 200, { name, dm: users[name].dm }, { 'set-cookie': sidCookie(name) }); }

// ---------- entrar con Discord (OAuth2) ----------
// Con DISCORD_CLIENT_ID + DISCORD_CLIENT_SECRET se entra con Discord en vez de elegir personaje + clave.
// La cuenta de Discord queda ligada a un personaje (la misma tabla que usa el bot con !soy). La DM: DISCORD_DM_IDS (ids separados
// por coma) o quien ya hizo "!soy dm <clave>" en el bot. Sin esas variables todo sigue con personaje + clave.
const DC_ID = process.env.DISCORD_CLIENT_ID, DC_SECRET = process.env.DISCORD_CLIENT_SECRET, DC_API = process.env.DISCORD_API || 'https://discord.com/api/v10';
const DC_DMS = (process.env.DISCORD_DM_IDS || '').split(',').map(x => x.trim()).filter(Boolean);
const OAUTH = !!(DC_ID && DC_SECRET);
const pendingDc = new Map(); // token → { uid, nombre, at }: entró con Discord pero todavía no eligió personaje (10 min)
const origin = req => process.env.PUBLIC_URL || `${/https/.test(req.headers['cf-visitor'] ?? '') ? 'https' : 'http'}://${req.headers.host}`;
const cookieOf = (req, k) => new RegExp(`(?:^|;\\s*)${k}=([\\w-]+)`).exec(req.headers.cookie ?? '')?.[1];
const redirect = (res, to, cookies = []) => { res.writeHead(302, { location: to, 'set-cookie': cookies }); res.end(); };
// cuenta de la página para un personaje (se crea sin clave si entra por Discord)
function accountOf(c) {
  if (c.owner && Object.hasOwn(users, c.owner)) return c.owner;
  let n = str(c.name, 20) || `pj${c.id}`;
  if (Object.hasOwn(users, n)) n = `${n.slice(0, 15)}#${c.id}`;
  users[n] = { dm: false }; c.owner = n; save('users.json', users);
  return n;
}
async function discordCallback(req, res, q) {
  if (!q.get('state') || q.get('state') !== cookieOf(req, 'dstate')) return redirect(res, '/?error=sesion');
  const tok = await (await fetch(`${DC_API}/oauth2/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: DC_ID, client_secret: DC_SECRET, grant_type: 'authorization_code', code: q.get('code') ?? '', redirect_uri: `${origin(req)}/api/auth/discord/callback` }) })).json();
  if (!tok.access_token) return redirect(res, '/?error=discord');
  const u = await (await fetch(`${DC_API}/users/@me`, { headers: { authorization: `Bearer ${tok.access_token}` } })).json();
  if (!u.id) return redirect(res, '/?error=discord');
  const link = qD.get.get(u.id), clear = 'dstate=; Path=/; Max-Age=0';
  if (link?.dm || (DC_DMS.includes(u.id) && !link?.char)) { // DM con personaje propio entra como su personaje
    if (!Object.hasOwn(users, 'DM')) { users.DM = { dm: true }; save('users.json', users); }
    return redirect(res, '/', [sidCookie('DM'), clear]);
  }
  const c = link?.char && S.chars.find(x => x.id === link.char);
  if (c) return redirect(res, '/', [sidCookie(accountOf(c)), clear]);
  const t = crypto.randomBytes(16).toString('hex');
  pendingDc.set(t, { uid: u.id, nombre: u.global_name || u.username, at: Date.now() });
  return redirect(res, `/?elegir=${t}`, [clear]);
}
setInterval(() => { for (const [k, v] of pendingDc) if (Date.now() - v.at > 6e5) pendingDc.delete(k); }, 6e4).unref();

http.createServer(async (req, res) => {
  try {
    const p = new URL(req.url, 'http://x').pathname;
    // La página pide shared.js con ?v=<hash>: Cloudflare le pone 4 h de caché a los .js y si no el navegador se queda con uno viejo.
    if (req.method === 'GET' && p === '/') { res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-cache' }); return res.end(INDEX()); }
    if (req.method === 'GET' && PUBLIC[p]) return sendFile(res, path.join(DIR, 'public', PUBLIC[p]), { 'cache-control': 'no-cache' });
    if (req.method === 'GET' && p.startsWith('/uploads/')) {
      const f = path.basename(p);
      if (!/^[0-9a-f]{32}\.(png|jpg|webp|gif)$/.test(f)) return send(res, 404, { error: 'no existe' });
      return sendFile(res, path.join(UP, f), { 'cache-control': 'public, max-age=31536000, immutable' });
    }
    // Entrar = elegir personaje (o la DM). La primera vez se crea la clave; después se pide.
    // ponytail: el primero que entra a un personaje sin clave se queda con él; la DM puede reiniciarla. Poner rate limit si se publica.
    if (req.method === 'GET' && p === '/api/roster') return send(res, 200, {
      chars: S.chars.map(c => ({ id: c.id, name: c.name, jugador: c.jugador, img: c.img, color: c.color, nivel: c.nivel, raza: c.raza,
        claimed: !!(c.owner && Object.hasOwn(users, c.owner)), pass: !!users[c.owner]?.hash, linked: !!qD.byChar.get(c.id) })),
      dm: Object.hasOwn(users, 'DM'), discord: OAUTH, nombre: pendingDc.get(new URL(req.url, 'http://x').searchParams.get('elegir') ?? '')?.nombre,
    });
    if (req.method === 'GET' && p === '/api/auth/discord') {
      if (!OAUTH) fail('el login con Discord no está configurado');
      const state = crypto.randomBytes(16).toString('hex');
      return redirect(res, `https://discord.com/oauth2/authorize?${new URLSearchParams({ client_id: DC_ID, response_type: 'code', scope: 'identify', redirect_uri: `${origin(req)}/api/auth/discord/callback`, state, prompt: 'none' })}`,
        [`dstate=${state}; HttpOnly; SameSite=Lax; Path=/; Max-Age=600`]);
    }
    if (req.method === 'GET' && p === '/api/auth/discord/callback') return await discordCallback(req, res, new URL(req.url, 'http://x').searchParams);
    // Primera vez con Discord: elige su personaje (uno que nadie tenga ligado). Si ese personaje ya tenía clave, se pide una vez.
    if (req.method === 'POST' && p === '/api/auth/discord/claim') {
      const { token, charId, pass } = JSON.parse(await body(req, 1e4)), pd = pendingDc.get(token) ?? fail('se venció, vuelve a entrar con Discord');
      const c = getChar(+charId);
      if (qD.byChar.get(c.id)) fail('ese personaje ya es de otra persona');
      const old = users[c.owner];
      if (old?.hash && !(typeof pass === 'string' && crypto.timingSafeEqual(hash(pass, old.salt), Buffer.from(old.hash, 'hex')))) fail(pass ? 'clave incorrecta' : 'este personaje ya tenía clave: escríbela una vez para ligarlo a tu Discord');
      qD.set.run(pd.uid, c.id, 0); pendingDc.delete(token);
      return startSession(res, accountOf(c));
    }
    if (req.method === 'POST' && p === '/api/login') {
      if (OAUTH) fail('aquí se entra con Discord');
      // máx. 10 intentos por IP cada 10 min (detrás del túnel la IP real viene en cf-connecting-ip)
      const ip = (/^(::1|127\.|::ffff:127\.)/.test(req.socket.remoteAddress) && req.headers['cf-connecting-ip']) || req.socket.remoteAddress, now = Date.now(), t = tries.get(ip);
      if (t && now - t.at < 6e5 && t.n >= 10) fail('demasiados intentos, espera unos minutos');
      tries.set(ip, t && now - t.at < 6e5 ? { at: t.at, n: t.n + 1 } : { at: now, n: 1 });
      const { who: w, pass } = JSON.parse(await body(req, 1e4));
      if (typeof pass !== 'string' || pass.length < 4 || pass.length > 200) fail('la clave necesita al menos 4 caracteres');
      let name;
      if (w === 'dm') name = 'DM';
      else {
        const c = getChar(+w);
        name = c.owner && Object.hasOwn(users, c.owner) ? c.owner : null;
        if (!name) { // primera vez: la cuenta se llama como el personaje
          name = str(c.name, 20) || `pj${c.id}`;
          if (Object.hasOwn(users, name)) name = `${name.slice(0, 15)}#${c.id}`;
          c.owner = name;
        }
      }
      if (Object.hasOwn(users, name)) {
        const u = users[name];
        if (!crypto.timingSafeEqual(hash(pass, u.salt), Buffer.from(u.hash, 'hex'))) fail('clave incorrecta');
      } else {
        const salt = crypto.randomBytes(16).toString('hex');
        users[name] = { salt, hash: hash(pass, salt).toString('hex'), dm: name === 'DM' };
        save('users.json', users);
        broadcast();
      }
      return startSession(res, name);
    }
    const u = who(req);
    if (!u) return send(res, 401, { error: 'inicia sesión' });
    if (p === '/api/me') return send(res, 200, u);
    if (p === '/api/logout') {
      sessions.delete(/sid=([0-9a-f]{64})/.exec(req.headers.cookie)[1]);
      return send(res, 200, {}, { 'set-cookie': 'sid=; Path=/; Max-Age=0' });
    }
    if (p === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write(`data: ${snapshot()}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    if (req.method === 'POST' && p === '/api/upload') {
      if (!u.dm) fail('solo la DM sube imágenes');
      const ext = UPLOAD_EXT[req.headers['content-type']] ?? fail('solo png, jpg, webp o gif');
      const name = `${crypto.randomBytes(16).toString('hex')}.${ext}`;
      fs.writeFileSync(path.join(UP, name), await body(req, 15e6));
      return send(res, 200, { url: `/uploads/${name}` });
    }
    if (req.method === 'POST' && p === '/api/act') {
      const a = JSON.parse(await body(req, 2e6));
      if (!Object.hasOwn(ACT, a?.type)) fail('acción desconocida');
      if (DM_ONLY.has(a.type) && !u.dm) fail('eso solo lo hace la DM');
      const snap = FIGHT_MOVES.has(a.type) && JSON.stringify(S); // foto para "Deshacer jugada", solo si la jugada sí se hizo
      const r = ACT[a.type](u, a);
      if (snap) { qR.add.run(Date.now(), 'jugada de pelea', qM.last.get()?.id ?? 0, snap); qR.trim.run(); }
      broadcast();
      return send(res, 200, { ok: true, ...r });
    }
    send(res, 404, { error: 'no existe' });
  } catch (e) {
    send(res, 400, { error: e.message });
  }
}).listen(PORT, HOST, () => console.log(`http://localhost:${PORT}`));
