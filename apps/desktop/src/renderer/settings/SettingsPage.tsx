import { useEffect } from 'react'
import type { Place } from '@evaos/shell-core'
import { AboutSection } from './AboutSection'
import { AssistantsSection } from './AssistantsSection'
import { ChangelogSection } from './ChangelogSection'
import { ChatSection } from './ChatSection'
import { ConnectionsSection } from './ConnectionsSection'
import { FilesSection } from './FilesSection'
import { LinksSection } from './LinksSection'
import { MeetingsSection } from './MeetingsSection'
import { DictationSection } from './DictationSection'
import { NotificationsSection } from './NotificationsSection'
import { SetupSection } from '../setup/SetupSection'
import { ThemeSection } from './ThemeSection'
import { UsageSection } from './UsageSection'
import { startSettings } from './settings-store'
import './settings.css'

const SECTIONS = {
  Theme: { Body: ThemeSection, desc: 'Colors, fonts and shape for the whole app.' },
  Assistants: {
    Body: AssistantsSection,
    desc: "Always-on agents, each with its own thread and a head on the rail at the window's left edge. Right click a head for its model, avatar and instructions.",
  },
  Chat: { Body: ChatSection, desc: "What conversations show besides Eva's replies." },
  Files: { Body: FilesSection, desc: 'How documents appear in the Files tab.' },
  Links: { Body: LinksSection, desc: 'Where clicked links open, by site.' },
  Notifications: {
    Body: NotificationsSection,
    desc: 'Desktop notifications on this Mac: what shows, and which assistants stay quiet.',
  },
  Meetings: {
    Body: MeetingsSection,
    desc: 'Live meeting recording on this Mac: when the shared screen is saved.',
  },
  Dictation: {
    Body: DictationSection,
    desc: 'Talk instead of type, in Relay or any app on this Mac. Hold fn to talk; double-tap fn to keep listening, then tap fn to finish.',
  },
  Connections: {
    Body: ConnectionsSection,
    desc: 'The services Relay reads from or signs in to. A key you save here stays in Relay: nobody, agents included, can read it back.',
  },
  Usage: {
    Body: UsageSection,
    desc: 'What omp on the Relay Host costs, who spends it, and what fails or runs slow.',
  },
  Setup: { Body: SetupSection, desc: 'Check your tools, AI sign-in, Relay Host and iPhone again.' },
  About: {
    Body: AboutSection,
    desc: 'This build, the host it talks to, and credits for the art Relay ships.',
  },
  Changelog: { Body: ChangelogSection, desc: 'Every build and host install, newest first.' },
} as const

export function SettingsPage({ place }: { place: Place }) {
  useEffect(() => {
    void startSettings()
  }, [])
  const name = (
    place.settingsSection in SECTIONS ? place.settingsSection : 'Theme'
  ) as keyof typeof SECTIONS
  const { Body, desc } = SECTIONS[name]
  if (name === 'Theme') {
    return (
      <div className="eva-settings eva-settings-theme" data-testid="settings-theme">
        <ThemeSection />
      </div>
    )
  }
  return (
    <div className="eva-settings" data-testid={`settings-${name.toLowerCase()}`}>
      <div className="eva-settings-col">
        <h1 className="eva-settings-title" data-page-title>
          {name}
        </h1>
        <p className="eva-settings-desc">{desc}</p>
        <Body />
      </div>
    </div>
  )
}
