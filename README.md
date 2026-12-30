# Dungeons and Papers · MathQuest

Juego de rol para practicar matemáticas. El alumnado recorre regiones, combate resolviendo preguntas y avanza mediante habilidades e historias. El docente gestiona el contenido desde el panel GM.

[Entrar al juego](https://dungeonsandpapers.vercel.app) · [Guía de cierre F7 y pruebas de aula](docs/MathQuest_cierre_F7.md) · [Mapa técnico para mantenimiento](REPOMIX_HANDOVER.md)

## Desarrollo local

La web usa Next.js 14, React 18 y TypeScript. Las Cloud Functions tienen su propio paquete en `functions/` y declaran Node.js 22. En el cierre se verificó la web con Node.js 24. La raíz contiene `bun.lock`. Esta alternativa con npm permite ejecutar las pruebas sin crear un segundo archivo de bloqueo en la raíz.

Desde un clon limpio, con Bash y npm, instala las dependencias de ambos paquetes. Algunas pruebas cargan Express desde el directorio de Functions. El ejecutor `tsx` se instala localmente para las pruebas.

```bash
npm install --no-save --package-lock=false --legacy-peer-deps tsx@4.23.18
npm --prefix functions ci
npm --prefix functions run build
```

Para abrir la interfaz, configura `.env.local` a partir de [las variables de ejemplo](.env.example) y ejecuta `npm run dev`. La aplicación escucha en el puerto 3000. No subas el archivo local al repositorio.

**Comprueba el destino antes de iniciar sesión.** [El cliente Firebase](src/lib/firebase.ts) construye las URL de Cloud Functions con un proyecto fijo. Cambiar las variables públicas de Firebase o usar una vista previa de Vercel no aísla esas llamadas. Para las pruebas de regresión usa datos simulados sin cuentas reales.

| Configuración | Uso |
| --- | --- |
| `NEXT_PUBLIC_FIREBASE_*` | Configuración del cliente web de Firebase. |
| `FIREBASE_PROJECT_ID` o `NEXT_PUBLIC_FIREBASE_PROJECT_ID` | Proyecto esperado por el servidor al verificar el token de Firebase. Debe coincidir con el de la sesión. |
| `CUSTOM_GEMINI_API_KEY` o `GEMINI_API_KEY` | Solo en el servidor para generar borradores del GM. No usar el prefijo `NEXT_PUBLIC_` ni guardar valores reales en el código. |

## Comprobaciones antes de abrir una PR

Ejecuta desde la raíz. El bucle se detiene si falla una suite. En F7 se ejecutaron 28. Las comprobaciones con el emulador de Firestore de F4 se realizaron por separado.

```bash
(
  set -e
  for suite in src/lib/__tests__/*.test.ts src/lib/export/__tests__/*.test.ts
  do
    node --import tsx "$suite"
  done
  npx tsc --noEmit
  npm --prefix functions run build
  npm run lint
  npm run build
)
```

## Publicación

Los cambios se revisan en una rama con PR en borrador. La integración con Vercel puede generar una vista previa y publicar la web al fusionar con `main`. Las reglas, las funciones, los índices y los datos de Firebase se gestionan por separado. F7 solo cambia documentación.
