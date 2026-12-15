# Formato de efectos (lo entiende el motor de la página)

Una habilidad u objeto puede tener `"efectos": [ ... ]`. Cada efecto:
{ "cuando": "al_golpear" | "al_usar" | "al_recibir_golpe" | "inicio_turno",
  "si": { "objetivo_tiene": "Six" } | { "yo_tengo": "Furia" } | { "prob": 25 } | { "vida_objetivo_bajo": 30 },   (opcional)
  "a": "objetivo" | "yo",   (opcional, por defecto "objetivo")
  "hacer": [ acciones ] }

- al_golpear: cuando el ataque conecta (no lo esquivaron). al_usar: al usarla, aunque no haga daño.
- al_recibir_golpe: para pasivas (cuando a mí me pegan). inicio_turno: para pasivas (al empezar mi turno).

Acciones:
- { "dano": "1d6", "tipo": "fisico" | "magico" | "verdadero", "elemento": "" }   (verdadero = ignora defensa y no se esquiva)
- { "curar": "2d6" }, { "curar_mana": 5 }, { "curar_energia": 5 }, { "quitar_mana": 5 }, { "quitar_energia": 5 }
- { "estado": { "nombre": "Veneno", "turnos": 3,
     "por_turno": { "dano": "1d4", "curar": 0, "mana": 0, "energia": 0 },
     "mods": { "DEFF": -5, "AGI": 2 },
     "pierde_turno": false, "no_ataca": false, "no_magia": false, "sin_energia": false } }
  (Miedo: "no_ataca": true · Sueño/Aturdido: "pierde_turno": true · bloquear energía: "sin_energia": true)
- { "quitar_estado": "Six" }

Pasivas (siempre activas): "pasivas": [ { "nombre": "", "descripcion": "", "mods": { "PV": 10 }, "mult": { "PV": 3 }, "efectos": [ ... ] } ]

Ejemplo (Pistolagrapadora Six + Seven):
"efectos": [
  { "cuando": "al_golpear", "si": { "objetivo_tiene": "Seven" }, "hacer": [ { "dano": "67", "tipo": "verdadero" }, { "quitar_estado": "Seven" } ] },
  { "cuando": "al_golpear", "hacer": [ { "estado": { "nombre": "Six", "turnos": 99 } } ] } ]
