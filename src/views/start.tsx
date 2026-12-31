import { Button, Callout, Heading, Input, RadioGroup, read, Row, Select, set, Skeleton, Stack, Text, Textarea } from 'orca'
import { agent, agents, screen, startForm, startWorkspace, updateStart } from '../state'

export function StartView() {
  const form = read(startForm)
  if (!form) return null
  const { projects } = form
  const loaded = read(agents)
  const chosen = read(agent)
  const withAgent = chosen !== 'none'
  const here = form.useHere && form.here !== null
  const ready = chosen !== null && (here ? withAgent : form.projectId !== null && form.name.trim() !== '')
  const base = form.branch && projects?.find((project) => project.id === form.projectId)?.remote ? form.branch : null
  return (
    <Stack gap="md">
      <Stack gap="xs">
        <Heading level={2}>{here ? 'Start agent' : 'Start workspace'}</Heading>
        <Text size="sm" muted>{form.subject}</Text>
      </Stack>
      {form.here ? (
        <RadioGroup
          label="Where"
          value={here ? 'here' : 'new'}
          options={[
            { value: 'here', label: 'In this workspace', description: `It is already on ${form.branch}.` },
            { value: 'new', label: 'In a new workspace' }
          ]}
          onChange={(value) => updateStart({ useHere: value === 'here' })}
        />
      ) : null}
      {here ? null : projects ? (
        <Stack gap="xs">
          <Select
            label="Project"
            placeholder="Choose a project"
            value={form.projectId ?? undefined}
            options={projects.slice(0, 500).map((project) => ({ value: project.id, label: project.name }))}
            onChange={(projectId) => updateStart({ projectId })}
          />
          {form.error === null && !projects.some((project) => project.remote !== null) ? (
            <Stack gap="xs">
              <Text size="xs" tone="warning">
                {`No project in Orca has ${form.fullName} as a remote. Add it to Orca, or choose another project.`}
              </Text>
              <Text size="xs" muted>
                Orca does not show plugins the projects on WSL hosts or paired servers. If yours is on one, create the workspace from Orca's
                sidebar.
              </Text>
            </Stack>
          ) : null}
        </Stack>
      ) : (
        <Skeleton lines={2} label="Looking for the project" />
      )}
      {here ? null : <Input label="Workspace name" value={form.name} maxLength={80} onChange={(name) => updateStart({ name })} />}
      {!here && base ? <Text size="xs" muted>{`Starts from ${base}.`}</Text> : null}
      {loaded ? (
        <Stack gap="xs">
          <Select
            label="Agent"
            placeholder="Choose an agent"
            value={here && !withAgent ? undefined : chosen ?? undefined}
            options={[
              ...loaded.agents.map((entry) => ({ value: entry.id, label: entry.name })),
              ...(here ? [] : [{ value: 'none', label: 'No agent' }])
            ]}
            onChange={(value) => set(agent, value)}
          />
          {loaded.warning ? (
            <Text size="xs" tone="warning">
              {loaded.warning}
            </Text>
          ) : null}
        </Stack>
      ) : (
        <Skeleton lines={1} label="Looking for agents" />
      )}
      {withAgent ? (
        <Stack gap="xs">
          <Textarea label="Prompt" rows={10} value={form.prompt} onChange={(prompt) => updateStart({ prompt })} />
          <Text size="xs" muted>
            The agent starts with this text. Read it first: {form.back === 'run' ? 'the logs in it come from code others may have pushed.' : 'anyone who can open issues wrote part of it.'}
          </Text>
        </Stack>
      ) : null}
      {form.error ? (
        <Callout tone="danger" title={here ? 'The agent did not start' : 'The workspace did not start'}>
          {form.error}
        </Callout>
      ) : null}
      <Row gap="xs">
        <Button icon="play" disabled={form.busy || !ready} onPress={startWorkspace}>
          {form.busy ? 'Starting…' : 'Start'}
        </Button>
        <Button variant="ghost" disabled={form.busy} onPress={() => set(screen, form.back)}>
          Cancel
        </Button>
      </Row>
    </Stack>
  )
}
