import { BatteryFull, Signal, Wifi } from 'lucide-react'
import type { ReactNode } from 'react'
import { Brand } from '~/client/components/brand'
import { Button } from '~/client/ui/button'
import { plane, type Pose } from './motion'
import './devices.css'

export function Phone({ children, pose }: { children: ReactNode; pose: Pose }) {
  return <div className="phone" style={plane(pose)}>
    <div className="phone-screen">
      <div className="status-bar">
        <span>9:41</span>
        <div className="camera" />
        <div className="flex items-center gap-1"><Signal size={16} /><Wifi size={16} /><BatteryFull size={21} /></div>
      </div>
      {children}
      <div className="home-indicator" />
    </div>
  </div>
}

export function Laptop({ children, pose, dashboard = false }: { children: ReactNode; pose: Pose; dashboard?: boolean }) {
  return <div className="laptop" style={plane(pose)}>
    <div className="laptop-screen">
      <div className="browser">
        <header className="flex items-center gap-1 border-b px-8 py-3">
          <Brand className="mr-auto" />
          {['Dashboard', 'Groups', 'Agents'].map(label =>
            <Button key={label} size="sm" variant="ghost"
              className={label === (dashboard ? 'Dashboard' : 'Groups') ? 'bg-accent' : ''}>{label}</Button>
          )}
        </header>
        <div className="viewport">{children}</div>
      </div>
      <div className="camera" />
    </div>
    <div className="base" />
  </div>
}
