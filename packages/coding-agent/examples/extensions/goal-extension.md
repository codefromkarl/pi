# Goal Extension for Pi

实现类似 Claude Code 的 `/goal` 功能，让 Agent 自主工作直到满足指定条件。

## 安装

Extension 已安装到 `~/.pi/agent/extensions/goal.ts`。

Pi 会自动发现并加载该扩展。如需重新加载，使用 `/reload`。

## 使用方法

### 设置 Goal

```
/goal all tests in src/auth pass
/goal the build completes without errors
/goal CHANGELOG.md has entries for all new features
```

设置后，Agent 会立即开始工作，无需额外提示。

### 查看状态

```
/goal status
```

显示：
- 当前 goal 条件
- 运行时长
- 已执行轮数
- 使用的评估模型
- 最近一次评估结果

### 清除 Goal

```
/goal clear
/goal off
/goal reset
```

### 无参数调用

```
/goal
```

如果有活跃 goal，显示简要状态；否则显示用法提示。

## 工作原理

```
用户设置 goal
      │
      ▼
┌─────────────────────────────────────────────────────────┐
│                   Agent 工作循环                         │
│  ┌─────────────┐                                       │
│  │ LLM 执行任务 │                                       │
│  └──────┬──────┘                                       │
│         │                                               │
│         ▼                                               │
│  ┌─────────────────────────────────────────────┐       │
│  │ turn_end 事件触发                           │       │
│  │   │                                         │       │
│  │   ▼                                         │       │
│  │ 评估器 (Haiku) 检查条件是否满足             │       │
│  │   │                                         │       │
│  │   ├── 满足 → 通知用户，清除 goal            │       │
│  │   │                                         │       │
│  │   └── 未满足 → 注入 guidance，继续下一轮    │       │
│  └─────────────────────────────────────────────┘       │
└─────────────────────────────────────────────────────────┘
```

### 核心组件

1. **状态管理**
   - `activeGoal` 变量存储当前 goal 状态
   - 包括条件、开始时间、轮数、评估结果

2. **事件监听**
   - `turn_end`: 每轮结束后触发评估
   - `session_start`: 恢复保存的 goal 状态
   - `session_shutdown`: 保存 goal 状态

3. **评估器**
   - 使用小模型 (Haiku) 进行快速判断
   - 分析最近的对话记录
   - 返回 `{met: boolean, reason: string}`

4. **自动继续**
   - 条件未满足时，通过 `pi.sendMessage()` 注入 guidance
   - `triggerTurn: true` 确保自动开始下一轮

## 评估器模型

默认使用 `anthropic/claude-haiku-3.5` 作为评估器。

如需更改，修改 `goal.ts` 中的：

```typescript
activeGoal = {
  // ...
  evaluatorProvider: "anthropic",        // 改为你的 provider
  evaluatorModel: "claude-haiku-3.5",    // 改为你的模型
};
```

## Goal 条件编写建议

评估器基于对话记录判断条件是否满足，因此条件应该是**可验证的**：

### ✅ 好的条件

```
all tests in test/auth.spec.ts pass
the build exits with code 0
src/utils.ts has been refactored into separate modules
CHANGELOG.md has entries for all new features
no TypeScript errors in the project
```

### ❌ 不好的条件

```
make the code better          (太模糊)
fix all bugs                  (无法验证)
optimize performance          (没有具体标准)
```

## 内置工具

扩展注册了 `report_goal_progress` 工具，LLM 可以主动报告进度：

```json
{
  "tool": "report_goal_progress",
  "params": {
    "status": "Completed refactoring auth module",
    "evidence": "All 15 tests passing, no TypeScript errors",
    "met": true
  }
}
```

当 LLM 设置 `met: true` 时，会在当前轮结束时触发评估。

## 会话持久化

Goal 状态会自动保存到 session：

- `goal-state`: 当前活跃的 goal（用于恢复中断的会话）
- `goal-achieved`: 已完成的 goal 记录

使用 `/resume` 恢复会话时，如果存在未完成的 goal，会自动恢复并继续工作。

## 限制

1. **评估器依赖对话记录**: 评估器只能看到对话中的信息，如果 LLM 没有展示证据（如测试结果），评估器无法判断
2. **小模型可能误判**: Haiku 等小模型可能对复杂条件判断不准确
3. **无外部验证**: 评估器不会自己运行命令或读取文件，只能基于已有对话判断

## 故障排除

### Goal 不自动继续

检查：
1. 扩展是否加载 (`/reload`)
2. 评估模型 API key 是否配置
3. 查看 status bar 是否显示 `◎ /goal active`

### 评估器报错

如果看到 `Evaluator error: ...`，检查：
1. 评估模型是否可用
2. API key 是否正确
3. 网络连接是否正常

### 手动触发评估

如果需要立即评估，可以使用工具：

```
Use the report_goal_progress tool to report that the goal is met.
```

## 源码位置

- 安装位置: `~/.pi/agent/extensions/goal.ts`
- 开发位置: `pi/packages/coding-agent/examples/extensions/goal-extension.ts`

## 相关文档

- [Pi Extensions 文档](../docs/extensions.md)
- [Pi Skills 文档](../docs/skills.md)
- [Claude Code /goal 文档](https://code.claude.com/docs/en/goal)
