# Kanban

Use the kanban for work that agents do while you are away or busy with other threads. You collect items, press **Play**, and review the results later. Each environment has one kanban for all its projects.

The kanban page is on web and desktop. Open it from the board icon at the bottom of the sidebar, or with **Open kanban** in the command palette. The number on the icon is the number of items in **Review**.

## Add an item

Tell the agent in any thread: “Add this to the kanban.” The agent replies with a numbered list of the requirements and decisions from the thread. Correct the list, or approve it. The agent then puts the same list in a new item in **To do** and selects a category. To skip the check, say “Add this to the kanban without asking.”

The new agent does not see your thread, so what is not in the list can be missed. Images do not go into the item.

An agent in Plan mode cannot add an item, because items run in Build mode. Change the thread to Build mode first.

Select an item in **To do** to change its text, category, project, start branch, pull request, model, or permissions. Drag items to change their order.

## Categories

A category is a type of work with its own prompt. The agent gets the prompt of the category, then the requirements of the item. **Implement feature** and **Check PR readiness** are there at the start. Choose **Categories** to edit them or add your own.

The category prompt and the requirements decide if the agent commits, pushes, or opens a pull request. The kanban adds no rule of its own.

## Run the items

Press **Play**. T3 Code starts the items in order and keeps up to **Agents at a time** in progress. Threads that you start yourself never count.

- Each item gets a new thread and a new worktree from the latest default branch. An item with a start branch uses that branch, and an item about a pull request uses the branch of the pull request.
- When an agent finishes, asks a question, needs approval, fails, or stops, its item goes to **Review** and the next item starts.
- When an agent reaches a usage limit, its item stays in progress and continues after the reset. No new item starts until then.
- **Pause** starts no new items. Items in progress continue.
- The queue continues after a server restart, and turns itself off when all items are done.

An item uses the model and permissions of its category, or the defaults of its project. It never gets more access than the thread that added it, unless you edit the item. See [permission modes](./permission-modes.md).

## Review the results

Select an item to see its result, branch, pull requests, exact prompt, and history. Choose **Open thread** to continue the work there. **Kanban** at the top of the thread takes you back to the item.

- If you send a message while the item is in progress, it keeps its place in the limit.
- If you send a message while the item is in **Review**, the thread works as a normal thread and uses no place in the limit.

Choose **Settle** when you are done. The item moves to **Past items**, where you can search it, until you delete it. A new message in its thread moves it back to **Review**.

## Show kanban threads in the sidebar

Kanban threads are hidden from the sidebar and send no notifications on web and desktop. To see them and get their notifications, open **Projects** beside Search and turn on **Show kanban threads**. Each device remembers its own choice. Search always finds kanban threads.

The mobile app shows kanban threads in its thread list, but sends no push notifications for them.
