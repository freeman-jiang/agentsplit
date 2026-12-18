import { bill } from './dinner'
import { ease } from './motion'

export const photoSend = -0.55

export function Attachment({ time }: { time: number }) {
  const attach = ease({ time, start: -1.66, end: -0.98 })
  const send = ease({ time, start: photoSend, end: 0.08 })
  // Keep one image in the phone as the preview moves into the composer and then the chat.
  const x = 24 - 2 * attach + 38 * send
  const y = 245 + 281 * attach - 462 * send
  const width = 342 - 206 * attach + 176 * send
  return <>
    <div className="preview-backdrop" style={{ opacity: 1 - attach }} />
    <div className="attachment" style={{
      transform: `translate3d(${x}px, ${y}px, 0) scale(${width / 342})`,
    }}><img src={bill.photo} alt="Restaurant receipt" /></div>
  </>
}
