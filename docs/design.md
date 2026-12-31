# One Runtime, Many Harnesses

**Every task pays for every rule you make a default.**

## The average hid a regression

One model. Thirty-five tasks across eight categories. We combined improvements from different tasks into a single profile. The mean score rose from 0.609 to 0.638.

On that number alone, we might have shipped it. The breakdown changed the decision.

| Task | Default | Unified | Per category |
|---|---:|---:|---:|
| Research | 0.487 | 0.770 | **0.867** |
| Programming | 0.500 | 0.392 | **0.700** |
| Data | **1.000** | 0.747 | 0.893 |
| All eight categories | 0.609 | 0.638 | **0.800** |

Research gained under the unified profile. Programming and data tasks lost ground. Even the specialized data profile fell short of the default.

**A change earns a wider scope by surviving a wider test.**

## Grow the library. Choose the context.

Connect a video editor to a coding agent and ask it to cut three seconds of silence from an interview. The timeline matters. Repository commit conventions have nothing to contribute.

Plugins determine what the system has. The harness selects what the task gets.

An editing profile can replace the coding identity, drop repository conventions and expose only the tools for inspecting, cutting and exporting clips. Even the definitions of excluded tools stay out of the model request. The editor remains installed when you return to coding.

This separation lets a team grow its library while keeping individual requests lean.

## Save the experiment in a file

Much of the work of tuning an agent goes into discovering which instructions help, which tools distract and which model fits the job. Save only the final answer and the next person has to rediscover those choices.

Atomix records them together in a **harness profile**. Give it a name, inspect the diff, commit a version, share it with a colleague or load it directly into an application.

Every switch starts from the base settings and installed capabilities. A reviewer coming from a backend development session inherits no editing tools from the previous role.

**The return on tuning grows with every run that can skip the tuning.**

## Reuse compounds mistakes, too

A research agent runs out of time with an empty deliverables folder. You add a rule to draft early and fill in the evidence later. The next report arrives on time.

If the grader checks only that a file exists, the rule has already won. If it checks whether reliable sources support each claim, the verdict is still open.

A separate profile lets you preserve the original, change one rule and try it against fresh tasks. One failure can suggest a hypothesis. One success is thin evidence for a new default.

## Measure the outcome you care about

The unified profile reduced mean uncached input from 30.2k to 23.5k tokens. Mean completion time **rose** from 291 to 320 seconds. With one profile per category, the figures were 23.0k tokens and 229 seconds.

If speed matters, measure elapsed time. If research quality matters, check the evidence. The easiest metric to collect can quietly become the goal.

The experiment varied prompt sections, tools, rules and some hooks together. It supports comparing configurations by task. It cannot tell us which individual change caused the gains.

## Start with one profile

1. **Pick a recurring failure.** Define a passing result and set aside similar tasks that will stay out of tuning.
2. **Keep the baseline.** Copy a profile and change one assumption. Use `/goal` to have the agent examine failures and try revisions. A separate judge decides whether to continue. Evaluate the deliverable against the criteria you set up front.
3. **Decide where the change belongs.** Retest in fresh sessions with equivalent workspaces and budgets. Keep a category-specific gain in that profile. Check other categories for regressions before changing a default.

[Start with a reviewer profile](harness.md) · [Reuse roles in an application](serve.md)

Results from *Atomix-CLI: Configurable, Switchable, Shareable Agent Harnesses through Structured Profiles*, Section IV, Tables I and II. Optimization ran for four rounds. Each task ran three times. The table shows three categories and the task-weighted mean across all eight.
