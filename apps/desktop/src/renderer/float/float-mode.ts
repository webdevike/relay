import { invoke } from '../ipc'

/**
 * The assistant this page floats when it is a floating assistant's window (main/float loads the
 * app's page with `?float=<id>`); null in the main window.
 */
export const floatAgent: string | null =
  typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('float')

/**
 * A floating assistant has no tabs or panes of its own: a link clicked in it (relay:// or web)
 * opens in the main window, which comes forward, as a click there would open it.
 */
export function openInMain(url: string): void {
  void invoke('float.openLink', { url })
}
