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

- **Historia**: el chat con el narrador. `!r <acción>` para rolear; `!help` muestra todos los comandos.
- **Personaje**: ficha, inventario (muñeco con espacios), habilidades equipables y recetas.
- **Peleas**: por filas (vanguardia y retaguardia) y turnos por velocidad. Los enemigos los puede mover la IA.
- **Bestiario / Objetos**: los ven todos; solo la DM edita.
- **Reglas**: todas las fórmulas son editables (vida, ataque, esquiva, huida, rescate, eventos al azar...).

El narrador nunca inventa números: dados, objetos, vida, estados, lugar, peleas y XP pasan por herramientas del servidor, con dados de verdad. Lo que invente (criaturas, objetos, pasivas raras) lo registra en el catálogo con el formato de `EFECTOS.md`.

## Archivos

- `server.js`: servidor, motor de reglas, peleas, efectos y estados, narrador (Gemini) y bot de Discord
- `public/index.html`: la página
- `public/shared.js`: lo que usan los dos (espacios, rarezas, filas, formatos para la IA, comandos)
- `EFECTOS.md`: formato de efectos, estados y pasivas
- `data/state.json` + `data/uploads/`: la partida inicial y sus imágenes
- `discord-import/`: el material original de Discord (fichas de criaturas e ítems, hojas de personaje, niveles) y sus transcripciones a JSON

El sistema de reglas, las criaturas, los ítems y las hojas son del grupo de rol (DM: Gwen).
