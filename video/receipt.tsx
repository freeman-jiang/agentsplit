import { bill, photoCaption } from './dinner'
import { ease } from './motion'

export const photoReady = -0.14
export const photoSend = 0.14

export function tray(time: number) {
  return ease({ time, start: -0.74, end: photoReady }) - ease({ time, start: photoSend, end: 0.55 })
}

export function Attachment({ time }: { time: number }) {
  const attach = ease({ time, start: -0.74, end: photoReady })
  const send = ease({ time, start: photoSend, end: 0.62 })
  // Keep one image in the phone as the preview moves into the composer and then the chat.
  const x = 24 - 2 * attach + 38 * send
  const y = 245 + 267 * attach - 448 * send
  const width = 342 - 206 * attach + 176 * send
  return <>
    <div className="preview-backdrop" style={{ opacity: 1 - attach }} />
    <div className="attachment" style={{
      transform: `translate3d(${x}px, ${y}px, 0) scale(${width / 342})`,
    }}><img src={bill.photo} alt="Restaurant receipt" /></div>
    <span className="photo-caption" style={{ opacity: ease({ time, start: 0.51, end: 0.73 }) }}>{photoCaption}</span>
  </>
}
