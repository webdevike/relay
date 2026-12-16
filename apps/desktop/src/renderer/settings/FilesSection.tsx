import { Radio, Stack } from '@mantine/core'
import { MarkdownStyleSchema, type MarkdownStyle } from '@evaos/contract'
import { setMarkdownStyle, useSettings } from './settings-store'

const descriptions: Record<MarkdownStyle, string> = {
  classic: 'Original Relay typography and spacing.',
  editorial: 'Serif headings and generous space between sections.',
  clean: 'Compact sans serif with a fine rule under the title.',
  writer: 'A narrower column with larger text and quiet headings.',
}

export function FilesSection() {
  const style = useSettings((s) => s.markdown_style)
  return (
    <Radio.Group
      label="Markdown style"
      description="Applies to rendered Markdown. Source view stays the same."
      value={style}
      onChange={(value) => void setMarkdownStyle(MarkdownStyleSchema.parse(value))}
      data-testid="settings-markdown-style"
    >
      <Stack gap="md" pt="md">
        {MarkdownStyleSchema.options.map((value) => (
          <Radio
            key={value}
            value={value}
            label={value.charAt(0).toUpperCase() + value.slice(1)}
            description={descriptions[value]}
          />
        ))}
      </Stack>
    </Radio.Group>
  )
}
