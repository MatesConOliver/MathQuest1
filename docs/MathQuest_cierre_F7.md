# Dungeons and Papers · Cierre de la auditoría de MathQuest

**30 de diciembre de 2026** · [Juego](https://dungeonsandpapers.vercel.app) · [Código verificado al cerrar F6](https://github.com/MatesConOliver/MathQuest1/tree/d43b17b85c4113909184023a6cbaf20ebf1af9d8)

**Estado** — F6 está fusionada en `main` y Vercel confirmó el despliegue. F7 documenta esa versión. No requiere publicar reglas, funciones, índices ni cambios de datos. El siguiente trabajo previsto es revisar contenido y recoger incidencias de aula.

## Para volver al juego en cinco minutos

1. Con una cuenta de prueba de jugador, abre el mapa. Comprueba los iconos y entra en un encuentro conocido. Responde, revisa la opción correcta y vuelve al mapa. Recarga y comprueba que las recompensas se conservaron una sola vez.
2. En una pregunta sin explicación, pulsa **Request Explanation**. Con la cuenta GM, abre [Explanations](https://dungeonsandpapers.vercel.app/gm?tab=explanations) y pulsa **Refresh**. La pregunta debe aparecer agrupada. Puedes detener la prueba aquí sin publicar nada.
3. En [Special Fights](https://dungeonsandpapers.vercel.app/gm?tab=specialFights), usa **Play Special Battle** para probar *The Twin Altars* sin subir de nivel a un personaje. Abre la ayuda con proyectiles en movimiento y comprueba que se detienen. La prueba aislada cubre el minijuego. El consumo de turnos, la vida del jefe y la fase 2 se comprueban en combate.
4. Si necesitas revisar contenido, abre [Export Center](https://dungeonsandpapers.vercel.app/gm?tab=exports). Para comparar datos elige **Full Audit** y JSON. Para una ficha sin soluciones elige **Student Worksheet** y revisa la vista previa. La exportación excluye datos privados y no permite restaurar una partida.

Estos enlaces abren producción. Un canje, una solicitud, un combate o un guardado pueden dejar cambios reales. Para ensayar sin persistencia, usa las pruebas locales con datos ficticios.

## Decisiones que conviene conservar

### Progresión y códigos

| Situación | Resultado esperado |
| --- | --- |
| Victoria con código de progreso | Se obtiene automáticamente. Al volver al mapa se evalúan la historia y las habilidades matemáticas. |
| Entrada manual del mismo código | Puede omitir las habilidades de una región que lo referencia directamente. La expresión narrativa completa sigue teniendo que cumplirse. |
| Entrada manual después de ganar el código | Añade el acceso manual sin repetir historia, botín, experiencia ni victoria. Volver a escribirlo no duplica el efecto. |
| Subárea con requisitos propios | Conserva sus requisitos de historia y habilidades. El permiso de la región no los elimina. |
| Código específico creado por el docente | El mismo campo de entrada permite tramitar el permiso configurado por el GM. Los permisos se conceden desde Cloud Functions. |
| Derrota o retirada del combate | No concede la progresión ni el botín de una victoria. Puede haber una historia de derrota configurada. |

**Ejemplo de comprobación.** En una región que exige un código y Álgebra 10, ganar el código con Álgebra 5 mantiene la región bloqueada. Introducirlo manualmente permite el acceso si se cumple el resto de la lógica. Una partida nueva descarta los accesos manuales de la anterior.

El editor conserva mayúsculas y signos. El juego compara sin distinguir mayúsculas. Los guiones, paréntesis y guiones bajos sí importan. Para **AND** se necesitan todas las condiciones y para **OR** basta una. La compatibilidad con requisitos antiguos de Geometric Clearing, Series Lakelet y Pascal Tree se limita a esas subáreas. El GM puede revisar la expresión y guardarla explícitamente.

### Combate, inventario e historias

- **Preguntas.** Las posiciones se barajan en cada aparición y permanecen estables durante la revisión. La corrección, las letras de referencia y los informes usan la opción original. Una posición puede coincidir por azar. En las explicaciones, identifica la respuesta por su contenido.
- **Reloj.** Confirmar si se abandona el combate deja el reloj en marcha. El equipo con durabilidad aporta tiempo en cada pregunta. Un consumible de tiempo afecta a la pregunta en curso. Los porcentajes de equipo se suman como bonificaciones. Dos factores de 1,05 aportan un 10 % conjunto.
- **Nivel.** Cada nivel aporta 5 de vida máxima base y un punto de atributo. La experiencia normal conserva el excedente. *Rare Candy* sube exactamente un nivel y deja la experiencia en cero.
- **Objetos.** El botín nuevo parte con la misma durabilidad que una compra. Un objeto clave se obtiene una sola vez por partida. Los objetos aleatorios pueden volver a salir. Los objetos clave y el registro de logros están protegidos frente a la venta. Que un artículo no esté en tienda no lo convierte en objeto clave.
- **Guardado.** Si falla la confirmación de un resultado, usa la recuperación de guardado de la pantalla. Comprueba el resultado tras recargar antes de dar por perdida una recompensa.
- **Historias.** Una historia repetible puede mostrarse de nuevo. Sus recompensas se conceden una vez por historia y partida. Tras un combate se conserva la navegación solicitada mientras se comprueban las historias. Si falla una consulta, el reintento conserva las ya obtenidas.
- **Pokemáticos.** El juego está abierto a cualquier jugador. La integración de códigos se reserva al alumnado del docente. El registro conserva el código de la actividad y permite recuperar logros de encuentros ya superados. No se premia dos veces la misma actividad por repetir un combate.

### The Twin Altars

La prueba se activa una sola vez cuando el rival de la última oleada queda al 50 % de vida o menos, incluso con un golpe que agotaría su vida. Si era el último turno disponible, se muestra el acierto y se explica la derrota porque todavía queda una segunda fase. No se abre el minijuego ni se añade un turno.

| Acción | Efecto |
| --- | --- |
| Abrir **How to Play** | Pausa el minijuego. Al cerrar la ayuda se reanuda. |
| Reintentar tras perder las vidas | Recupera tres vidas gratis y conserva el progreso de la ronda. |
| Completar las tres rondas | El rival recupera toda la vida y comienza la segunda fase. |
| Retirarse de la prueba | Se descuenta el 30 % de la vida máxima, redondeado hacia abajo, con un mínimo de 10. Si el personaje sobrevive, el rival recupera toda la vida y entra en fase 2. Si no, termina en derrota. |

En fase 2 el reloj consume tiempo a la velocidad configurada. Por defecto avanza un 25 % más rápido. Se respeta un 0 % explícito. El alumnado ve «suma y producto de raíces» en lugar del epónimo. Se conservan el identificador interno y los textos originales guardados.

### Panel GM y explicaciones

El editor comprueba los identificadores al crear o copiar, preserva tipos de Firestore y evita borrar etiquetas automáticamente al abrir el panel. Si las etiquetas de una pregunta corresponden a varias regiones, elige el ámbito curricular antes de generar la explicación.

1. El alumno ve la explicación publicada o solicita una. Cada alumno suma una sola solicitud por pregunta. **Report Issue** sigue siendo independiente.
2. El GM ordena por demanda y selecciona preguntas. Gemini genera borradores privados en serie. También se puede editar el texto manualmente.
3. Antes de publicar, comprueba el razonamiento, la opción correcta y las fórmulas. Si cambió la pregunta, revisa de nuevo el borrador. Publica uno o usa **Publish Reviewed** con la selección revisada.
4. Verifica el resultado con una cuenta de jugador. La generación se hace desde el servidor con autorización GM. El alumno no necesita aportar una clave.

## Qué se comprobó y qué queda abierto

| Hito | Evidencia y alcance |
| --- | --- |
| F0–F2 | Exportación, combate, progresión, accesos, iconos y editores. Se conservan las pruebas de regresión en el repositorio. |
| Firebase antes de F3 | El registro de Cloud Shell confirmó los bloques A, B, C y D. Se llegaron a verificar 12 funciones en el inventario de D. |
| F3 | La consulta narrativa `getStoryForTrigger` quedó verificada en v8, Node 22, con código de `ab11937`. |
| [F4 · PR 1](https://github.com/MatesConOliver/MathQuest1/pull/1) | `8232734`. Explicaciones y cola privada. Se hicieron 63 comprobaciones con el emulador y una prueba de integración. El 30/12/2026 a las 17:38 UTC se verificaron las reglas publicadas de Firestore en la base predeterminada. |
| [F5 · PR 2](https://github.com/MatesConOliver/MathQuest1/pull/2) | `22e3291`. Orden de respuestas y requisitos de subáreas. Sin migración de contenido. |
| [F6 · PR 3](https://github.com/MatesConOliver/MathQuest1/pull/3) | `d43b17b`. Jugabilidad y prueba especial. Vercel confirmó el despliegue. En Chromium local se probaron controles de escritorio y táctiles simulados, pausa, reintento y retirada. |
| F7 | Sobre el árbol fusionado de F6 se repitieron 28 suites de 28 con éxito. TypeScript de la web y de Functions sin errores. Compilación de Next.js correcta. ESLint registró 46 advertencias y cero errores. Solo se redactó documentación. |

Las comprobaciones de Firebase de la tabla son históricas. En F7 no se han vuelto a consultar datos de producción. Queda por observar el uso en Safari de un iPad físico y el recorrido completo de una partida real con historias encadenadas. Las pruebas locales no reproducen la latencia de la red escolar.

### Prioridades para el próximo trimestre

1. **Contenido.** Revisar manualmente las cinco preguntas señaladas en la exportación del 26/12/2026. Si se corrige una respuesta, comprobar también su explicación publicada. El solucionario de revisión se conserva fuera del repositorio público.
2. **Fibonacci Forest.** Sigue en construcción. Antes de abrir más rutas, comprobar que existe una fuente jugable para los requisitos de `counted_stones_archway` y `fibonacci-tree`. La exportación anterior no permitía identificar todas las fuentes. Confirmar con datos actuales antes de cambiar los requisitos.
3. **Balance.** Mantener los combates iniciales de 5 HP, el guiño al 73 y la especialización de atributos. Repetir un rival dos o tres veces para practicar preguntas diferentes es deseable. El nivel 20 al terminar las primeras tres o cuatro regiones es una orientación de diseño. Antes de reajustar, observar repeticiones, nivel de llegada y derrotas por falta de turnos en clase.
4. **Incidencias.** Priorizar pérdidas de progreso, respuestas mal corregidas, bloqueos y fallos reproducibles de guardado. Registrar pantalla, rival o título de pregunta, acción, resultado esperado y observado, dispositivo, navegador y si persistió tras recargar. Omitir nombres, direcciones, códigos y datos de sesión.

### Para quien retome el desarrollo

- Partir de la versión actual de [GitHub](https://github.com/MatesConOliver/MathQuest1), revisar la diferencia desde `d43b17b` y consultar `README.md` y `REPOMIX_HANDOVER.md`. Una copia antigua de AI Studio o de Repomix puede ir por detrás de `main`.
- Si una regla de juego resulta ambigua, preguntar al docente antes de cambiarla. Reproducir el fallo con datos ficticios, cubrirlo con una prueba y proponer un cambio acotado en una rama con PR en borrador.
- Una vista previa de Vercel puede usar los mismos servicios de Firebase que producción. La URL de funciones está fijada en `src/lib/firebase.ts`. Comprobar el destino antes de probar escrituras. No usar partidas del alumnado para ensayos.
- El cliente sigue gestionando parte del personaje y del progreso. Las reglas protegen operaciones concretas y el acceso entre cuentas. El diseño no garantiza que toda la partida se valide en el servidor.
- Tratar web y Firebase por separado. Ante una regresión de la web, identificar el primer cambio y valorar revertir la PR afectada. Antes de cambiar Firebase, comparar el estado activo, respaldar el componente y acordar el alcance. Una reversión de la web no revierte datos, funciones ni reglas.
