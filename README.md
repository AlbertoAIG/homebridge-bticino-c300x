# homebridge-bticino-c300x

Plugin de Homebridge para el videoportero **BTicino Classe 300X (C300X)**. Usa el
mismo **agente nativo** que instala la integración de Home Assistant
[memphi2/ha-bticino-c300x](https://github.com/memphi2/ha-bticino-c300x) dentro
del videoportero. No hay nube ni cambios en el equipo: el plugin habla con la
API HTTP del agente (puerto 8091) y con su servidor RTSP (puerto 6554).

En HomeKit aparece **un timbre con cámara** (accesorio "Video Doorbell") que
incluye:

| Función | Cómo se hace |
| --- | --- |
| Notificación del timbre con foto | Al pulsar la placa → `ringDoorbell()` al instante; la foto sale del propio videoportero |
| Ver la cámara | RTSP `/doorbell` del agente → FFmpeg → SRTP a HomeKit (H.264 copiado, sin recodificar) |
| Contestar | Abrir el vídeo mientras suena **contesta** la llamada (`/calls/{id}/actions/answer`); cerrarlo **cuelga** |
| Hablar (audio bidireccional) | El micrófono del iPhone/iPad va por el *backchannel* RTSP del agente (G.711); el agente lo pasa a Speex si el equipo usa Speex |
| Abrir la puerta | Cerradura dentro del mismo accesorio: el botón aparece en la vista en directo. Durante una llamada abre la placa que llamó |
| Sensor de movimiento | Enlazado a la cámara: "movimiento" mientras llaman, "sin movimiento" el resto del tiempo |
| HomeKit Secure Video | Graba cada llamada en iCloud (requiere hub de casa e iCloud+) |
| Opcional | Luz de escalera, sensores de contacto de puerta, una cerradura por placa |

## Requisitos

- Videoportero con el **agente de ha-bticino-c300x instalado y con vídeo
  configurado** (si ya ves la cámara y contestas desde Home Assistant, está
  listo). El plugin no instala nada en el equipo.
- Homebridge 1.8+ o 2.x, Node.js 18/20/22.
- FFmpeg con `libfdk_aac` (audio AAC-ELD). El plugin depende de
  `ffmpeg-for-homebridge`, que lo incluye; no hace falta instalar nada más.
- Homebridge debe poder llegar a los puertos **8091/tcp** (API) y **6554/tcp**
  (RTSP) del videoportero. El cortafuegos del agente ya los abre para toda la
  LAN.

## 1. Sacar el token del agente

Por SSH en el videoportero:

```sh
sed -n '/"api"/,/}/p' /home/bticino/cfg/extra/c300x-native-agent/config.json
```

Copia el valor de `"token"`. Si en el bloque RTSP hay usuario y contraseña,
cópialos también:

```sh
sed -n '/"rtsp"/,/}/p' /home/bticino/cfg/extra/c300x-native-agent/config.json
```

## 2. Instalar el plugin

Desde la carpeta del plugin (o el `.tgz` generado con `npm pack`):

```sh
sudo npm install -g ./homebridge-bticino-c300x-0.3.1.tgz
# o, en la terminal de Homebridge UI:  npm install /ruta/homebridge-bticino-c300x-0.3.1.tgz
```

## 3. Configuración mínima

```json
{
  "platform": "BticinoC300X",
  "name": "Videoportero",
  "host": "192.168.1.50",
  "token": "EL_TOKEN_DEL_AGENTE"
}
```

Todo lo demás se puede ajustar desde Homebridge UI (formulario en español).
Reinicia Homebridge y añade el accesorio en la app Casa: **es un accesorio
aparte** (las cámaras se publican fuera del puente). En el log verás
`Please add [Videoportero XXXX] manually in Home app. Setup Code: ...`; usa
"Añadir accesorio → Más opciones" y el mismo PIN de Homebridge.

## Placa exterior 20 / 21 (detección automática)

No hace falta configurar nada. El plugin decide qué placa usar para abrir la
puerta y para la vista en directo (fuera de llamadas) en este orden:

1. `unit` si lo pones en la configuración;
2. si el agente solo conoce una placa, esa;
3. **la placa que llamó la última vez**: el agente identifica al llamante por
   su trama de bus (`*8*9#1#…*21##`); el plugin la aprende y la guarda (solo
   si viene de una trama real, nunca de la suposición por defecto);
4. la placa predeterminada del equipo (`p_default` de `conf.xml`).

Durante una llamada no se adivina nada: la puerta que se abre es la del
llamante (`/outdoor-units/current/actions/unlock` con el `call_id`), y si el
agente aún no sabe quién llama (menos de 1 s tras pulsar) el plugin reintenta.
La vista en directo marca la placa explícitamente (`unit: "21"`), así que no
hay espera ni "fallback" desde la 20.

En el arranque el log lo indica, por ejemplo:

```
Outdoor units: 20 "Portal" [default] (archive), 21 (seen); station default: 20.
Outdoor unit used for the door and the live view: 21 (learned from the last ring).
```

## Timbre instantáneo y convivencia con Home Assistant

El agente solo admite **una** suscripción de eventos push, y Home Assistant
renueva la suya cada 5 minutos. Si el plugin se suscribiera, Home Assistant
dejaría de recibir el timbre (y viceversa). Por eso hay dos modos:

- **`poll` (por defecto)**: el plugin lee la tabla de llamadas del agente
  (`GET /api/v1/calls`) cada 300 ms. Es una petición local muy ligera; el
  retardo medio es ~150 ms + red. **Funciona a la vez que Home Assistant.**
- **`webhook`**: el agente empuja los eventos a Homebridge (puerto 8581). Es
  inmediato, pero **quita la suscripción a Home Assistant**. Úsalo solo si
  dejas de usar la integración de HA. Queda además un sondeo lento como red
  de seguridad.

## Cómo se comporta

- **Pulsan el timbre** → notificación en todos los dispositivos con la foto
  del visitante (el plugin la pide al equipo ~1,2 s después de la pulsación,
  cuando ya hay imagen).
- **Abres la notificación / el vídeo mientras suena** → se contesta la llamada
  y se oye y se habla (pulsa el micro en la app Casa). La pantalla de casa
  deja de sonar. Si prefieres solo mirar sin contestar, pon
  `"answerOnStream": false`.
- **Cierras el vídeo** → se cuelga (`"hangupOnStreamEnd": false` para no
  hacerlo).
- **Botón de la cerradura** en la vista en directo → abre la puerta.
- **Vídeo sin llamada** → abre una vista bajo demanda de la placa (como
  "autoencendido"), con audio y micro.
- La miniatura en reposo muestra la última imagen (del último timbre o vista);
  no se enciende la cámara solo para refrescar la miniatura, para no generar
  tráfico en el bus.

## Sensor de movimiento y HomeKit Secure Video

El accesorio lleva un **sensor de movimiento "Timbre" enlazado a la cámara**:

- Al pulsar la placa pasa a **movimiento detectado**.
- Vuelve a **sin movimiento** `motionSeconds` después de la última pulsación
  (30 s por defecto), o antes si la llamada termina (como mínimo 10 s).
- El resto del tiempo está siempre en **sin movimiento**: no hay falsos avisos.

Con esto, en la app Casa → ajustes de la cámara → **Grabación** puedes elegir
"Transmitir y permitir grabación". Al llamar al timbre:

1. el plugin se conecta al vídeo de la llamada por la ruta solo-vídeo del
   agente (`/doorbell-video`). Esa ruta **no contesta** la llamada y el agente
   la comparte con Home Assistant y con el directo de HomeKit;
2. lo codifica a H.264 con libx264 (resolución y bitrate que pide el hub) en
   MP4 fragmentado;
3. el hub lo guarda en iCloud como un clip del evento.

Limitaciones de la grabación:

- **No hay "pre-buffer"**. La cámara del videoportero solo está encendida
  durante una llamada, así que el clip empieza en la pulsación, no unos
  segundos antes.
- **El clip lleva una pista de audio en silencio**. Antes de contestar, el
  equipo no envía audio de la calle, y la ruta que comparte la llamada es solo
  de vídeo.
- La codificación gasta CPU en la máquina de Homebridge mientras dura el
  evento (unos 30 s por llamada). En una Raspberry Pi puedes usar
  `"recordingEncoder": "h264_v4l2m2m"`.
- Si después de actualizar no aparece la opción de grabación, quita el
  accesorio de la app Casa y vuelve a añadirlo.
- **El clip termina con la llamada.** Los últimos segundos (menos de 4) se
  pierden. HomeKit descarta toda la grabación si pasan más de 5 s sin
  recibir datos, así que el plugin entrega cada fragmento en cuanto está
  listo y cierra el clip sin esperar al último trozo.

**La grabación nunca deja la cámara bloqueada.** El sensor de movimiento es
solo un aviso para HomeKit y no ocupa la cámara. La grabación sí ocupa la
conexión de vídeo, pero solo mientras dura la llamada:

- **Durante la llamada** el directo de HomeKit y el de Home Assistant
  comparten el vídeo con la grabación.
- **Cuando la llamada termina**, la grabación suelta la conexión en
  milisegundos, aunque el sensor siga unos segundos en "movimiento".
- **Si aun así la grabación siguiera conectada**, al abrir el directo se
  corta la grabación y la cámara pasa al directo. Esto podría pasar, por
  ejemplo, si el aviso de fin de llamada se perdiera.

Esto importa porque, sin llamada en curso, el agente solo deja compartir el
vídeo entre clientes iguales. Una grabación solo de vídeo que se quedara
conectada haría que rechazara un directo con audio (RTSP 453).

Al abrir el directo mientras suena, el plugin ahora **contesta primero y
luego se conecta** al audio. Mientras la llamada no está contestada, el
agente solo comparte el vídeo con clientes sin audio (como la grabación).
Con `"answerOnStream": false` el directo durante la llamada es solo vídeo y
no la contesta.

## Probar sin pulsar el timbre de la calle

Con `"simulateRingSwitch": true` aparece en el accesorio un interruptor
**"Simular timbre"**. Al encenderlo:

1. el plugin **enciende la cámara de la placa** como una vista a demanda
   (la misma que usa el directo fuera de una llamada);
2. HomeKit recibe el **aviso de timbre** con su foto, real, de la cámara;
3. el sensor de movimiento pasa a "movimiento" y, si tienes HomeKit Secure
   Video activo, se **graba el clip**;
4. puedes abrir el **directo con audio** desde el aviso;
5. a los `simulateSeconds` (20 s por defecto) termina sola. También puedes
   apagar el interruptor para acabarla antes.

Lo que la prueba **no** hace:

- No hay llamada. El monitor de casa no suena y no se contesta ni se cuelga
  nada.
- Abrir la puerta funciona como siempre y **abre de verdad**.
- Si hablas desde el directo, se oye en la placa de la calle, como en
  cualquier vista a demanda.

El aviso de timbre llega a todas las personas de la casa que lo tengan
activado. Si alguien llama de verdad durante la prueba, la llamada real
tiene prioridad y la prueba se cancela.

## Opciones

| Opción | Por defecto | Descripción |
| --- | --- | --- |
| `apiPort` / `rtspPort` | 8091 / 6554 | Puertos del agente |
| `rtspUsername` / `rtspPassword` | vacío | Solo si el agente tiene RTSP con usuario |
| `unit` | vacío (auto) | Forzar la placa exterior |
| `exposeAllUnits` | false | Una cerradura más por cada placa |
| `answerOnStream` | true | Ver mientras suena = contestar |
| `hangupOnStreamEnd` | true | Cerrar el vídeo = colgar |
| `twoWayAudio` | true | Micrófono hacia la calle |
| `talkGain` | 1 | Volumen de tu voz en la placa (p. ej. 2) |
| `eventMode` | `poll` | `poll` o `webhook` (ver arriba) |
| `pollIntervalMs` | 300 | Intervalo del sondeo |
| `stairLight` | false | Interruptor momentáneo de luz de escalera |
| `doorContacts` | true | Sensor de contacto si la placa informa de la puerta |
| `motionSensor` | true | Sensor de movimiento del timbre enlazado a la cámara |
| `motionSeconds` | 30 | Segundos de "movimiento" tras cada pulsación |
| `simulateRingSwitch` | false | Interruptor "Simular timbre" para probar sin pulsar la placa |
| `simulateRingName` | Simular timbre | Nombre de ese interruptor |
| `simulateSeconds` | 20 | Duración de la llamada de prueba (5–90 s) |
| `recording` | true | HomeKit Secure Video |
| `recordingEncoder` | `libx264` | `libx264` o `h264_v4l2m2m` |
| `videoCodec` | `copy` | `copy`, `libx264` o `h264_v4l2m2m` |
| `audioCodec` | `AAC-ELD` | `AAC-ELD` u `OPUS` |
| `videoProcessor` | ffmpeg-for-homebridge | Ruta a otro FFmpeg |
| `debugFfmpeg` | false | Salida de FFmpeg en el log |

## Arquitectura

```
Placa (bus) ─► C300X ─► agente nativo ──HTTP 8091──► plugin: eventos, abrir, contestar, fotos
                              │
                              └─RTSP 6554 (TCP intercalado)──► cliente RTSP del plugin
                                   ▲ backchannel G.711            │ RTP H.264 + PCMU
                                   │                               ▼
                        FFmpeg (voz: AAC-ELD/OPUS → PCMU)   FFmpeg (copia H.264, PCMU → AAC-ELD)
                                   ▲                               │ SRTP
                                   └──────────── HomeKit ◄─────────┘
```

El plugin tiene su propio cliente RTSP porque FFmpeg no sabe enviar audio por
el *backchannel*: lee vídeo y audio del agente, los reenvía a FFmpeg por UDP
local (con secuencia y marcas de tiempo continuas aunque la conexión RTSP se
reconecte) y escribe el audio de tu micrófono en el canal de vuelta de la
misma conexión, que es lo que el agente exige para el talkback.

## Problemas frecuentes

- **`HTTP 401`** → token incorrecto.
- **No hay vídeo** → mira en HA que la cámara funcione; activa `debugFfmpeg`.
  Si tu FFmpeg no es el de ffmpeg-for-homebridge, comprueba `libfdk_aac` o usa
  `"audioCodec": "OPUS"`.
- **Se ve pero no te oyen** → otro cliente (p. ej. HA) inició la vista y el
  agente solo deja hablar al que la inició; el log lo avisa. Sube `talkGain`
  si se oye bajo.
- **El timbre de HA dejó de funcionar** → tienes `eventMode: "webhook"`;
  vuelve a `poll`.
- **No aparece el clip de HomeKit Secure Video** → mira el log tras la
  llamada:
  - `HomeKit is recording the doorbell event.`: el hub pidió el vídeo.
  - `HomeKit finished the recording (…)`: el hub lo recibió entero. Si aun
    así no hay clip, revisa en la app Casa qué actividad graba (con
    "Personas", una prueba sin nadie delante no se guarda) y el modo
    "Cuando haya alguien en casa".
  - `HomeKit stopped the recording: …`: dice por qué lo cortó el hub (por
    ejemplo, *timeout* o *bad data*). Abre una incidencia con esa línea.

## Versiones y releases

Cada versión se publica sola en
[Releases](https://github.com/AlbertoAIG/homebridge-bticino-c300x/releases),
con su `.tgz` listo para instalar. Al subir a `main` un `package.json` con un
número de versión nuevo, GitHub Actions (`.github/workflows/release.yml`)
pasa las pruebas, crea la etiqueta `vX.Y.Z` y la release, y adjunta el
paquete. Las versiones anteriores están en `.github/release-history`.

Para instalar una versión desde GitHub:
`npm install -g https://github.com/AlbertoAIG/homebridge-bticino-c300x/releases/download/v0.3.1/homebridge-bticino-c300x-0.3.1.tgz`

## Pruebas

`npm test` arranca un agente simulado (API + RTSP con vídeo y audio de prueba)
y comprueba: grabación HKSV de una llamada (MP4 fragmentado válido, 1280x720,
con AAC) mientras se abre el directo, el sensor de movimiento (enlazado, en
reposo sin movimiento, se apaga al acabar), detección del timbre en < 600 ms, aprendizaje de la placa 21,
foto del timbre, vista durante la llamada (contestar, vídeo descifrable por un
receptor SRTP, audio hacia HomeKit, voz hacia la placa en PCMU, colgar), vista
bajo demanda a la placa 21, y apertura de puerta con y sin llamada. Con
`AUDIO=OPUS npm test` se prueba el códec OPUS.

## Aviso

Proyecto independiente, sin relación con BTicino/Legrand ni con el autor de
ha-bticino-c300x. Licencia Apache-2.0.
