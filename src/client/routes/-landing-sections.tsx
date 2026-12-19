import { useEffect } from 'react'
import { LandingAgents } from '~/client/components/landing-agents'
import { LandingFeatures } from '~/client/components/landing-features'
import { LandingFree } from '~/client/components/landing-free'

/** Below-the-fold landing sections, loaded only for signed-out visitors. */
export function LandingSections() {
  // Honor direct links to #connect or #free once the lazy sections mount.
  useEffect(() => {
    const id = window.location.hash.slice(1)
    if (id) document.getElementById(id)?.scrollIntoView()
  }, [])
  return (
    <>
      <LandingFeatures />
      <LandingAgents />
      <LandingFree />
    </>
  )
}
