import type { Elements, RenderElement } from 'claude-code'

export type StoredView =
  | { kind: 'offer'; line: string; shownAt: number }
  | { kind: 'explained'; line: string; text: string; shownAt: number }
  | { kind: 'failed'; line: string; shownAt: number }

export type RenderView =
  | StoredView
  | { kind: 'explaining'; line: string }

export type AbovePromptUI = Pick<Elements['desktop'], 'Box' | 'Text' | 'Button'> & {
  Markdown?: Elements['desktop']['Markdown']
}

export type ViewHandlers = {
  onLearnMore: () => void
  onKnown: () => void
  onDismiss: () => void
}

export const PREFIX = 'Heads up · '

export function renderAbovePrompt(ui: AbovePromptUI, view: RenderView, handlers: ViewHandlers): RenderElement {
  const { Box, Text, Button, Markdown } = ui

  const header = Text({
    wrap: 'wrap',
    children: [
      Text({ dimColor: true, children: PREFIX }),
      view.line,
    ],
  })

  if (view.kind === 'explaining') {
    return Box({
      flexDirection: 'column',
      children: [
        header,
        Box({
          flexWrap: 'wrap',
          children: [
            Text({ dimColor: true, children: '正在生成解释… ' }),
            Button({ key: 'heads_up_dismiss', label: '关闭', onPress: handlers.onDismiss }),
          ],
        }),
      ],
    })
  }

  if (view.kind === 'explained') {
    const body = Markdown
      ? Markdown({ text: view.text })
      : Text({ wrap: 'wrap', children: view.text })
    return Box({
      flexDirection: 'column',
      children: [
        header,
        body,
        Box({
          flexWrap: 'wrap',
          children: [
            Button({ key: 'heads_up_known', label: '已经知道', onPress: handlers.onKnown }),
            Button({ key: 'heads_up_dismiss', label: '关闭', onPress: handlers.onDismiss }),
          ],
        }),
      ],
    })
  }

  if (view.kind === 'failed') {
    return Box({
      flexDirection: 'column',
      children: [
        header,
        Box({
          flexWrap: 'wrap',
          children: [
            Text({ dimColor: true, children: '生成解释失败 ' }),
            Button({ key: 'heads_up_learn_more', label: '了解更多', onPress: handlers.onLearnMore }),
            Button({ key: 'heads_up_known', label: '已经知道', onPress: handlers.onKnown }),
            Button({ key: 'heads_up_dismiss', label: '关闭', onPress: handlers.onDismiss }),
          ],
        }),
      ],
    })
  }

  return Box({
    flexDirection: 'column',
    children: [
      header,
      Box({
        flexWrap: 'wrap',
        children: [
          Button({ key: 'heads_up_learn_more', label: '了解更多', onPress: handlers.onLearnMore }),
          Button({ key: 'heads_up_known', label: '已经知道', onPress: handlers.onKnown }),
          Button({ key: 'heads_up_dismiss', label: '关闭', onPress: handlers.onDismiss }),
        ],
      }),
    ],
  })
}
