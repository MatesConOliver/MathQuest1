# MathQuest · Guía de mantenimiento

Consulta primero [el cierre de F7](docs/MathQuest_cierre_F7.md) para entender las decisiones pedagógicas y [el README](README.md) para ejecutar las pruebas. Comprueba la rama y el último commit antes de trabajar. El archivo `repomix-output.xml` es una captura histórica y puede omitir cambios posteriores. El código de la revisión elegida es la referencia.

## Qué abrir según el síntoma

| Síntoma | Punto de entrada | Lógica que conviene revisar |
| --- | --- | --- |
| Pregunta repetida, corrección o informe | [BattleScreen](src/app/play/components/BattleScreen.tsx) | [Orden de respuestas](src/lib/answerOrder.ts) y [contenido mostrado](src/lib/questionDisplay.ts). Las posiciones apuntan a índices originales. |
| Reloj, turnos o fase 2 | [useBattle](src/app/play/hooks/useBattle.ts) | [Reloj](src/lib/combatTimer.ts), [reglas de los altares](src/lib/twinAltars.ts) y [minijuego](src/app/play/components/specialFights/Loc2VietaScales.tsx). Mantener los identificadores existentes en los encuentros. |
| Resultado sin confirmar o partida antigua | [Resolución](src/lib/battleResolution.ts) | [Bloqueo de combate](src/lib/battleLock.ts) y [partida](src/lib/characterRun.ts). Distinguir el combate (`battleId`) de la partida (`runId`). |
| Estadísticas, botín o venta | [Estadísticas](src/lib/gameStats.ts) y [nivel](src/lib/levelProgression.ts) | [Botín](src/lib/encounterLoot.ts), [política de objetos](src/lib/itemPolicy.ts), [tienda](src/lib/shopTransactions.ts) y [logros](src/lib/pkm.ts). |
| Región bloqueada o código rechazado | [Mapa](src/app/map/page.tsx) | [Progreso manual](src/lib/progressionCodes.ts), [accesos GM](functions/src/accessCodes.ts), [requisitos](src/lib/unlock.ts), [expresiones](src/lib/flagLogic.ts) y [subáreas](src/lib/subAreaFlags.ts). |
| Historia ausente o recompensa duplicada | [Historias tras el combate](src/lib/postBattleStories.ts) | [Progresión del mapa](src/lib/progression.ts), [recompensas](src/lib/storyRewards.ts) y [consulta de historias](functions/src/index.ts). Diferenciar una respuesta vacía de un fallo de red. |
| Explicación pendiente o desactualizada | [Panel GM](src/app/gm/panels/ExplanationsPanel.tsx) | [Solicitudes](src/lib/explanations.ts), [publicación transaccional](src/lib/explanationPublishing.ts), [autorización](src/lib/server/verifyGmRequest.ts) y [generación](src/lib/server/solveQuestionHandler.ts). |
| Cambios inesperados en el editor | [Paneles GM](src/app/gm/panels) | [Validación y clonación](src/lib/gmDataIntegrity.ts) y [exportaciones](src/lib/export). Comprobar la diferencia entre editar el original y guardar una copia. |
| Iconos visibles solo para el GM | [Contexto de iconos](src/context/SystemIconsContext.tsx) | [Resolución de iconos](src/lib/systemIcons.ts). Revisar `system_settings/icons` y el formato anterior `locations/system_icons` con una cuenta de prueba de jugador. |

## Acceso y límites operativos

- Mantener la única cuenta GM configurada en [el panel](src/app/gm/page.tsx). La cuenta escolar del docente es exclusivamente de jugador. Una denegación de acceso de esa cuenta al panel es intencionada. No añadirla a listas de administradores ni ampliar sus permisos en Firebase.
- El panel, el verificador de la API, [Firestore](firestore.rules) y [Storage](storage.rules) realizan comprobaciones diferentes. La generación de explicaciones exige un token de Firebase del GM con correo verificado. Las reglas de Storage permiten lectura pública y comprueban la existencia del documento `admins/{uid}` para escribir. No deducir permisos de Storage a partir de la pestaña visible en el panel.
- Para un fallo de generación, distinguir autenticación del GM, configuración de servidor, respuesta de Gemini y publicación en Firestore. Una generación correcta deja un borrador privado. El guardado final vuelve a leer la pregunta y el borrador en una transacción.
- El mapa consulta hasta 500 documentos de encuentros para reconocer códigos de progreso introducidos manualmente. Es un límite de esa consulta, no del número de combates que puede jugar un alumno. Si el catálogo se aproxima al límite, revisar la búsqueda antes de ampliar contenido.
- Las funciones heredadas `getStory` y `getEncounter` en [el código de Functions](functions/src/index.ts) devuelven 501. No confundirlas con `getStoryForTrigger`. Antes de retirar o sustituir una función, comprobar consumidores y versión desplegada.
- Una prueba con credenciales reales puede afectar a producción. Para comprobar un cambio de reglas usa un emulador y datos ficticios. El build de la web no valida permisos de Firebase.

## Cómo continuar una incidencia

1. Reproduce el problema con el recorrido mínimo y aclara cualquier ambigüedad de diseño con el docente.
2. Añade un caso en [las pruebas de juego](src/lib/__tests__) o en [las pruebas de exportación](src/lib/export/__tests__). Revisa el resultado en el navegador cuando cambie la interacción.
3. Ejecuta las comprobaciones del README. Describe qué se probó, qué quedó simulado y si hace falta una actuación separada en Firebase.
4. Abre una PR en borrador y revisa la vista previa. Evita sobrescribir `main` al importar el proyecto en otro editor. Mantén fuera de Git las claves, las exportaciones privadas, las soluciones del docente y los respaldos de producción.
