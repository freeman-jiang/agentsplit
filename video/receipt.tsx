import { Paperclip } from 'lucide-react'
import { bill } from './dinner'
import { orderSend } from './dictation'
import { ease } from './motion'

export const photoReady = -0.14

export function attachmentMotion(time: number) {
  const attach = ease({ time, start: -0.74, end: photoReady })
  const send = ease({ time, start: orderSend, end: orderSend + 0.46 })
  return { attach, send }
}

export function Attachment({ attach, send }: ReturnType<typeof attachmentMotion>) {
  // Keep the image aligned with the same text as it travels from the composer to the bubble.
  const x = 24 + 3 * attach + 19 * send
  const y = 245 + 159 * attach - 312 * send
  return <>
    <div className="preview-backdrop" style={{ opacity: 1 - attach }} />
    <div className="attachment" style={{
      transform: `translate3d(${x}px, ${y}px, 0) scale(${1 - 28 * attach / 342})`,
    }}>
      <div className="attachment-name" style={{ opacity: attach }}>
        <Paperclip size={15} />{bill.restaurant}.png
      </div>
      <img src={bill.photo} alt="Restaurant receipt" />
    </div>
  </>
}
