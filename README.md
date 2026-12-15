# Backrooms RPG

Página para una partida de rol en los Backrooms: personajes, inventario con 38 espacios, bestiario, objetos, recetas, peleas por filas con su propio motor, y un narrador con Gemini que juega en la página y en Discord (`!r <acción>`).

## Correrlo

Necesita Node 24 o más nuevo. No tiene dependencias: usa `node:sqlite` y `fetch`, que ya trae Node.

    node server.js            # http://localhost:8080

La primera vez carga `data/state.json`, una partida limpia con los personajes, el bestiario, los objetos, los niveles y las recetas, sin cuentas ni chat. Desde ahí todo se guarda en `data/rpg.db` (SQLite), que no va en el repo.

## Variables (opcionales)

| Variable | Para qué |
|---|---|
| `PORT`, `HOST` | Puerto y dirección (por defecto 8080, 0.0.0.0) |
| `PUBLIC_URL` | La dirección pública, ej. `https://rpg.ejemplo.com` (para Discord) |
| `GEMINI_API_KEY` | El narrador. `GEMINI_MODEL` cambia los modelos (por defecto `gemini-3.5-flash-lite,gemini-flash-lite-latest`) |
| `DISCORD_TOKEN` | El bot de Discord (activa "Message Content Intent" en el portal) |
| `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET` | Entrar con Discord en vez de personaje + clave |
| `DISCORD_DM_IDS` | IDs de Discord de quien es la DM, separados por coma |

### Entrar con Discord

1. En https://discord.com/developers/applications, en tu app, ve a OAuth2 y agrega el redirect `PUBLIC_URL/api/auth/discord/callback`.
2. Copia el Client ID y el Client Secret a las variables de arriba.
3. La primera vez cada quien elige su personaje y queda ligado a su Discord. El bot también lo reconoce, sin `!soy`.

Sin esas variables se entra eligiendo el personaje y creando una clave la primera vez.

## Cómo se juega

Todo el rol pasa en Discord; la página es para ver fichas, inventario, bestiario y objetos.

**En Discord**
- `!r <acción>`: rolear; responde el narrador (Gemini). Sin `!`, es charla fuera de rol. `!help` lista todo.
- `!inv`, `!ficha`, `!tirar 2d6+FUE`, `!grupo crear/unir/salir/disolver` (el narrador espera a que actúe todo el grupo).
- **Peleas** (DM): `/pelea <escena>` → Gemini saca de la escena los enemigos y el nivel y los busca en el bestiario. Si alguno no existe, avisa y ofrece botones (usar uno parecido, crearlo con IA, quitarlo). La DM marca quién pelea → **Empezar** → se abre un hilo.
  - En el hilo, lo que escribe cada jugador es su acción. Cuando actuaron todos, el motor resuelve la ronda (dados reales, daño, esquivas, estados; los enemigos actúan solos) y Gemini la narra.
  - `/ronda` la resuelve ya, aunque falte alguien; `/fin` termina la pelea. Al terminar se reparte el botín, se da XP y se cierra el hilo.
- `/dar`: dar un objeto a un jugador. `!criatura <texto>` / `!objeto <texto>`: registrar algo en el catálogo pegando la info como sea.
- La DM: `DISCORD_DM_IDS`, o una vez `!soy dm <clave>`.

**En la página**: Personaje (ficha, inventario con muñeco, habilidades, recetas), ⚔ Pelea (solo para ver, mientras hay una), Bestiario, Objetos. La DM también tiene Jugadores (narrador: instrucciones, manual, memoria, deshacer; niveles) y Reglas (todas las fórmulas son editables).

El narrador nunca inventa números: dados, objetos, vida, estados, lugar, peleas y XP pasan por herramientas del servidor, con dados de verdad. Lo que invente (criaturas, objetos, pasivas raras) lo registra en el catálogo con el formato de `EFECTOS.md` (lo pide con `ver_formato`).

## Pendiente / ideas

- La pantalla vieja de peleas sigue en `public/index.html` (`viewRoom`, `hudButtons`, `runFx`…), pero ya no se usa: se puede borrar.
- El modelo lite (`gemini-3.5-flash-lite`) a veces aplica un efecto aunque la tirada falló; uno más grande narra mejor, pero en el plan gratis se satura.
- Las peleas en hilo necesitan que el bot tenga permiso de crear hilos públicos; si no, se juega en el canal.

## Archivos

- `server.js`: servidor, motor de reglas, peleas, efectos y estados, narrador (Gemini) y bot de Discord
- `public/index.html`: la página
- `public/shared.js`: lo que usan los dos (espacios, rarezas, filas, formatos para la IA, comandos)
- `EFECTOS.md`: formato de efectos, estados y pasivas
- `data/state.json` + `data/uploads/`: la partida inicial y sus imágenes
- `discord-import/`: el material original de Discord (fichas de criaturas e ítems, hojas de personaje, niveles) y sus transcripciones a JSON

El sistema de reglas, las criaturas, los ítems y las hojas son del grupo de rol (DM: Gwen).
