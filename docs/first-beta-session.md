# First outside session

This is the observer's checklist for [#363](https://github.com/fenerax/chunk-picker-rs3/issues/363).
The outside journey and real-phone check are both **pending**.

## Before inviting anyone

- Resolve the maintainer and data-use decision in [#379](https://github.com/fenerax/chunk-picker-rs3/issues/379).
  Read the [known data gaps](research/source-chunk-beta-2026-12-16.md).
- Arrange one volunteer outside the original duo and a real phone. Use
  disposable characters and a test group with an owner who can stay throughout.
  Moving a character freezes progress and revokes keys. Never move a real save
  for this exercise. No plugin or original-picker import is needed.
- Issue the volunteer a single-use beta link
  ([operator guide](linux-operator.md#invite-only-beta-admission)). Invite-only
  sign-in refuses a new person who has neither a beta link nor a pending group
  invitation. Send it privately. Have them open it in a clean browser profile.
- Prepare an expired group invitation and a fresh one. Have the owner available
  to create another for rejoining. Arrange for someone to confirm receipt in
  the Feedback inbox. Use a short, unique test phrase and no personal details.

## What to ask and what to observe

Read only the prompt. Let the tester find each control. Record where they
hesitate, what they expected and any hint they need.

| Prompt | Observer checks |
| --- | --- |
| Open this link and sign in. Start a map and finish one task. | Give the beta link. Check that they reach their first character without help. Mark that character A. Record its chunk and completed task. Reload and verify both. Add a second character B and leave its map distinguishable. |
| Roll two choices for your next chunk. Compare them and pick one. Then tell me why one task on the new list is available. | Check that they find Compare tasks, read both lists and unlock one choice. They should open How? on an available task. Have them tick a task, use Undo, tick it again and reload. The new chunk, its task list and the tick must all survive. |
| Try this invitation. What would you do next? | Give the expired link first. Check that the tester knows to request a fresh link and can recover without losing progress. |
| Join the group with A. What do you expect to happen to your map? | Pause before confirmation. Check that they understand the new slot starts on the group's map. After joining, have them find the frozen solo map under Account → Past maps. It should be read-only and retain the first task. |
| Finish a different task in the group. Switch to B, refresh, then return to A. | Verify the active character on every screen. The new tick belongs to A. B and the frozen map are unchanged. |
| Leave the group, then get back in. | A gets a new empty solo map and a frozen group snapshot. The group keeps its progress. The old invite cannot rejoin A. Confirm a fresh invite works. |
| On your phone, find a chunk, inspect it, perform a chunk action, open Tasks and switch characters. | Use a physical phone. Check map gestures, menus, visible actions and that the selected character persists on reload. Record browser and orientation. |
| On the phone, report something confusing from this session. | Let them discover Feedback. Include the agreed test phrase. Confirm the send result and independently match it in the operator inbox. |

## Decision record

For each row record **pass**, **needed help**, **blocked** or **untested**,
plus device, build, observed result and time spent waiting. Keep the notes
private. Omit names, invite links, keys and save data from issue reports.

Stop on misplaced progress or an unexpected map change. Preserve the observed
state for review. Track each blocker or confusing step separately with a
synthetic reproduction. Retest after fixes. The owner records acceptance in
the [launch checklist](launch-readiness.md) and roadmap entries A19 and G6
only after both human checks pass.
