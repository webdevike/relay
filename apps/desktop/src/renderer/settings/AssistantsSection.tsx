import { Button } from '@mantine/core'
import { IconMessageChatbot, IconPlus } from '@tabler/icons-react'
import { AssistantsGrid } from '../assistants/AssistantsGrid'
import { useAssistants } from '../assistants/assistants-store'
import { newAssistant, useNewAssistant } from '../assistants/new-assistant'
import { ListEmpty } from '../ui/list'
import '../assistants/assistants.css'

/**
 * Settings > Assistants: New assistant, then a card per registry assistant (AssistantsGrid): its
 * portrait, name, status and the age of its last reply; a card opens its thread. Each one's own
 * settings (model, thinking, avatar, instructions) are on its rail head's right-click menu.
 */
export function AssistantsSection() {
  const data = useAssistants((s) => s.data)
  const creating = useNewAssistant((s) => s.creating)
  const failed = useNewAssistant((s) => s.failed)
  const relayUp = data?.relayUp === true
  return (
    <>
      <div className="eva-as-actions">
        <Button
          variant="default"
          size="xs"
          leftSection={<IconPlus size={14} stroke={1.5} aria-hidden />}
          disabled={!relayUp}
          title={relayUp ? undefined : 'Relay is not connected'}
          loading={creating}
          onClick={() => void newAssistant()}
          data-testid="assistants-new"
        >
          New assistant
        </Button>
        {failed === null ? null : (
          <p className="eva-as-dim eva-as-error" data-testid="assistants-new-error">
            {failed}
          </p>
        )}
      </div>
      {data === null ? null : data.agents.length === 0 ? (
        <ListEmpty
          data-testid="assistants-empty"
          icon={<IconMessageChatbot size={28} stroke={1.5} aria-hidden />}
          title="No assistants yet"
        >
          Create one with New assistant: it sets itself up in its first chat with you.
        </ListEmpty>
      ) : (
        <AssistantsGrid agents={data.agents} />
      )}
    </>
  )
}
