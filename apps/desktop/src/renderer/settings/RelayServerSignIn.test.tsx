import { afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MantineProvider } from '@mantine/core'
import type { RelayRemoteStatus } from '@evaos/contract'
import { remoteStore } from '../pages/nav-gate'
import { RelayServerSignIn } from './RelayServerSignIn'

vi.mock('../ipc', () => ({ invoke: vi.fn(), on: vi.fn(() => () => {}) }))

const status = (patch: Partial<RelayRemoteStatus>): RelayRemoteStatus => ({
  loginEnabled: true,
  url: null,
  active: null,
  restartNeeded: false,
  connected: false,
  needsSignIn: false,
  hostName: null,
  features: [],
  showAdvanced: false,
  ...patch,
})

const ui = () =>
  render(
    <MantineProvider env="test">
      <RelayServerSignIn />
    </MantineProvider>,
  )

afterEach(() => remoteStore.setState({ status: null }))

describe('RelayServerSignIn', () => {
  it('renders nothing without the opt-in', () => {
    remoteStore.setState({ status: status({ loginEnabled: false }) })
    ui()
    expect(screen.queryByTestId('relay-remote-form')).toBeNull()
    expect(screen.queryByTestId('relay-remote-signed-in')).toBeNull()
    expect(screen.queryByText(/Sign in/)).toBeNull()
  })

  it('offers the form when signed out, and the signed-in state with a restart after', () => {
    remoteStore.setState({ status: status({}) })
    const { unmount } = ui()
    expect(screen.getByTestId('relay-remote-form')).toBeInTheDocument()
    unmount()
    remoteStore.setState({
      status: status({ url: 'https://relay.example.com', restartNeeded: true }),
    })
    ui()
    expect(screen.getByTestId('relay-remote-signed-in')).toHaveTextContent(
      'Signed in to relay.example.com',
    )
    expect(screen.getByTestId('relay-remote-restart')).toBeInTheDocument()
    expect(screen.queryByTestId('relay-remote-form')).toBeNull()
  })

  it('asks to sign in again when the server turned this Mac away', () => {
    remoteStore.setState({
      status: status({
        url: 'https://relay.example.com',
        active: 'https://relay.example.com',
        needsSignIn: true,
      }),
    })
    ui()
    expect(screen.getByTestId('relay-remote-signed-out-by-server')).toBeInTheDocument()
    expect(screen.getByTestId('relay-remote-server')).toHaveValue('relay.example.com')
  })
})
