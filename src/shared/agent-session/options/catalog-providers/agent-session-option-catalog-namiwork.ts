import { agentChoiceCliApply } from '../../../agent-launch/choices/agent-choice-cli-apply'
import {
  isAgentSessionInteractionMode,
  NAMIWORK_INTERACTION_MODE_CHOICES
} from '../permissions/agent-session-interaction-mode'
import type { AgentSessionOptionCatalog } from './agent-session-option-catalog-types'

const NAMIWORK_EFFORT_CHOICES = [
  { value: 'default', label: 'Default' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'Extra high' },
  { value: 'max', label: 'Max' }
]

export const NAMIWORK_SESSION_OPTION_CATALOG: AgentSessionOptionCatalog = {
  supportsWorkerLaunchPreferences: true,
  models: [],
  // The TUI accepts these startup flags. Native chats send the same values through ACP.
  modelApply: agentChoiceCliApply(
    'namiwork',
    [{ kind: 'value', names: ['--model'], lift: 'separate-and-long-equals' }],
    '--model'
  ),
  unknownModelOptions: [
    {
      id: 'effort',
      label: 'Reasoning effort',
      category: 'thought_level',
      kind: { type: 'select', choices: NAMIWORK_EFFORT_CHOICES, defaultValue: 'default' },
      apply: agentChoiceCliApply(
        'namiwork',
        [
          {
            kind: 'value',
            names: ['--effort'],
            lift: 'separate-and-long-equals',
            recognizes: (value) => NAMIWORK_EFFORT_CHOICES.some((choice) => choice.value === value)
          }
        ],
        '--effort'
      )
    },
    {
      id: 'interactionMode',
      label: 'Mode',
      category: 'mode',
      kind: { type: 'select', choices: NAMIWORK_INTERACTION_MODE_CHOICES, defaultValue: 'default' },
      apply: agentChoiceCliApply(
        'namiwork',
        [
          {
            kind: 'value',
            names: ['--mode'],
            lift: 'separate-and-long-equals',
            recognizes: isAgentSessionInteractionMode
          }
        ],
        '--mode'
      )
    }
  ]
}
