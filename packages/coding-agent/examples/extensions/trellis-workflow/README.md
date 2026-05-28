# Trellis Workflow Enhancement

This document describes the enhanced Trellis workflow features integrated into pi.

## Features

### 1. Task Lifecycle Hooks

Automatically run commands when task lifecycle events occur.

#### Configuration

Add to `.trellis/config.yaml`:

```yaml
hooks:
  after_create:
    - 'echo "Task created: $TASK_JSON_PATH"'
    - 'curl -X POST https://hooks.slack.com/... -d "text=Task created"'
  
  after_start:
    - 'echo "Task started"'
  
  after_finish:
    - 'echo "Task finished"'
  
  after_archive:
    - 'echo "Task archived"'
```

#### Environment Variables

- `TASK_JSON_PATH`: Path to the task's `task.json`
- `TRELLIS_PROJECT_ROOT`: Project root directory
- `TRELLIS_HOOK_EVENT`: The event name (`after_create`, `after_start`, `after_finish`, `after_archive`)

#### Commands

- `/trellis:hooks` - Show configured hooks
- `/trellis:hooks test` - Test hooks configuration

### 2. Session-Scoped Active Task Pointers

Each AI session maintains its own active task pointer, allowing multiple windows to work on different tasks simultaneously.

#### How It Works

- Session runtime stored in `.trellis/.runtime/sessions/<context-key>.json`
- Each session gets a unique context key (from `TRELLIS_CONTEXT_ID` env or auto-generated)
- Active task is automatically set when creating or starting tasks

#### Commands

- `/trellis:session` - Show current session runtime information

### 3. Automatic Workflow State Injection

Injects workflow state context into each user prompt, so the AI always knows what to do next.

#### How It Works

- Reads `[workflow-state:STATUS]` blocks from `.trellis/workflow.md`
- Injects the matching block based on current task status
- Statuses: `no_task`, `planning`, `in_progress`, `completed`

#### Workflow State Blocks

Add to `.trellis/workflow.md`:

```markdown
[workflow-state:no_task]
No active task. Ask if the user wants to create a new task.
[/workflow-state:no_task]

[workflow-state:planning]
Task is in planning phase. Continue requirements discovery.
[/workflow-state:planning]

[workflow-state:in_progress]
Task is in progress. Continue implementation.
[/workflow-state:in_progress]

[workflow-state:completed]
Task is completed. Run final verification and archive.
[/workflow-state:completed]
```

## Enhanced Commands

### /trellis:create

Creates a new task and sets it as the active task.

```
/trellis:create Implement user authentication
```

### /trellis:start

Starts a task and runs `after_start` hooks.

```
/trellis:start 05-28-user-auth
```

### /trellis:finish

Finishes the current task and runs `after_finish` hooks.

```
/trellis:finish
```

### /trellis:archive

Archives a task and runs `after_archive` hooks.

```
/trellis:archive 05-28-user-auth
```

## Integration with Existing Features

### dispatch_subagent Tool

The `dispatch_subagent` tool now automatically:
- Reads session runtime to find active task
- Loads `design.md` and `implement.md` if present
- Provides enhanced context to sub-agents

### Sub-Agent Context

Sub-agents now receive:
- Spec files from `implement.jsonl` / `check.jsonl`
- `prd.md` (requirements)
- `design.md` (technical design) - NEW
- `implement.md` (implementation plan) - NEW
- Research files from `research/` directory

## Example Workflow

1. **Create task**: `/trellis:create Implement user auth`
   - Creates task directory
   - Sets as active task
   - Runs `after_create` hooks

2. **Plan requirements**: Brainstorm with AI
   - AI reads `[workflow-state:planning]` block
   - Writes `prd.md`, `design.md`, `implement.md`

3. **Start implementation**: `/trellis:start 05-28-user-auth`
   - Changes status to `in_progress`
   - Runs `after_start` hooks
   - AI reads `[workflow-state:in_progress]` block

4. **Implement**: Use `dispatch_subagent` tool
   - Sub-agent receives full context
   - Implements code per specs

5. **Check**: `/trellis:check`
   - Reviews against specs
   - Runs lint/type-check

6. **Finish**: `/trellis:finish`
   - Changes status to `completed`
   - Runs `after_finish` hooks

7. **Archive**: `/trellis:archive 05-28-user-auth`
   - Moves to archive
   - Runs `after_archive` hooks

## Troubleshooting

### No active task found

Run `/trellis:session` to check runtime state. If no active task:
- Create one: `/trellis:create <title>`
- Or start existing: `/trellis:start <task-name>`

### Hooks not running

1. Check configuration: `/trellis:hooks`
2. Verify `.trellis/config.yaml` syntax
3. Check hook commands are executable

### Workflow state not injecting

1. Verify `.trellis/workflow.md` exists
2. Check `[workflow-state:STATUS]` blocks are properly formatted
3. Ensure task status is set correctly

## Files

- `trellis.ts` - Main trellis extension with lifecycle hooks
- `trellis-workflow.ts` - Workflow state injection extension
- `trellis-execute.ts` - Goal-driven task execution
- `trellis-config-example.yaml` - Example configuration
