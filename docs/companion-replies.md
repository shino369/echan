# Reply to a Codex conversation

Replies are an optional, temporary permission on the PC. A paired phone starts with playback controls only. A reply goes into the existing Codex conversation as user input. It can trigger tools with the permissions already in effect there. Only grant this to a trusted device, using a trusted model and viewer on the PC.

## Codex CLI

1. Start the Companion bridge, pair a phone, and keep the connection open. Use the private HTTPS origin on your tailnet. Keep the Codex App Server local.
2. In the working Codex CLI session, get its full thread ID. Use the root conversation. The CLI must use its shared background server, and the echan hooks must be enabled. Use the same local OS user and Codex home for the CLI and the bridge.
3. On the PC, check the conversation under **Companion → Shared sessions**, or use the commands below. The `share` command **replaces** the list, so include any other sessions you want to keep. Select the session for audio, then make sure an ordinary response from the CLI reaches the phone. [Automatic sharing and per-device mute](../companion/android/README.md#choose-sessions) leave reply permissions unchanged. Removing a share revokes access to that target.

   ```sh
   echan companion share "codex:<thread-id>"
   echan companion select "codex:<thread-id>"
   echan companion route phone
   ```

4. In the PC tray choose **Companion → Codex CLI replies**, check the device ID and thread ID, then confirm. Alternatively, use the following local commands with the paired device ID and full thread ID.

   ```sh
   echan companion devices
   echan companion replies allow "<device-id>" "codex:<thread-id>"
   echan companion status
   ```

5. Tap **返信** beside the caption or the matching session or inbox entry. On Home, a button for a different conversation names the authorized destination. You can also long-press the ordinary floating avatar while it displays the authorized conversation. Holding the avatar opens the reply screen with the microphone off. To dictate, hold **押して話す** on that screen, release, and review the draft. Check the destination before sending. A new notification never redirects your draft. The button explicitly says when the message will be added to a running turn. If the turn changes, recheck the destination. A result of "accepted" means Codex accepted the input. It says nothing about the success of the requested work.
6. Choose **Disable replies** in the PC tray or run `echan companion replies off` to withdraw permission without changing playback. Use this before leaving or closing a CLI session, since Codex may keep the thread loaded after the terminal exits.

Only one device and one conversation can hold a grant at a time. Granting replaces the previous permission. It expires in 15 minutes or sooner on socket replacement, disconnection, device revocation, sharing removal, loss of the Codex connection or bridge shutdown. Reloading the page requires a fresh PC grant. A request already accepted by Codex cannot be recalled by revoking the grant.

## Codex Desktop

Keep the destination open. Share the original conversation, let a completed reply reach E-chan, and choose **Companion → Codex Desktop replies** on the PC. Confirm the exact device and thread. You can also run this command locally.

```sh
echan companion replies allow-desktop "<device-id>" "codex:<thread-id>"
```

On the phone, verify the label and tap **順番待ちで送信** to submit one message to the existing conversation. Desktop may read it later, in a new turn. If a receipt is missing, check the original conversation and its pending messages before trying again. E-chan attempts to withdraw its unconsumed message after 15 seconds, on losing the grant or on a normal shutdown. This is a best effort. A crash, an edit or a race with consumption may leave the message queued after the grant ends. Use **Disable replies** or `echan companion replies off` to prevent new submissions.

Desktop uses a local `codex app-server --stdio` client. E-chan checks the current account, exact unarchived Desktop root, most recent completed turn and empty queue before dispatch. It does not infer whether the owning window is open from the local client's status. It adds one text input and checks for a matching client ID and text in recent user messages. A queue acknowledgement by itself does not count as delivery. A cancelled entry is rejected. Ambiguous results stay unknown. Long conversations with many new items may require manual confirmation.

## When the phone loses its connection

Losing the last paired connection during Phone playback puts both devices on Hold and ends reply permission. While the bridge is running, it can still prepare completed replies for the selected, shared sessions. The PC keeps them in its existing memory-only inbox. The default limits are 20 entries, 30 minutes and 32 MiB of audio. A manual Hold, disabled history, device revocation or a bridge restart does not start this collection.

Reconnect and choose an entry in **受信箱** to play just that reply. Reconnecting does not resume playback. Pick the listening device again for future speech and request a fresh reply grant on the PC. If a send result was lost, check the result before sending another message.

## Transport and compatibility

For CLI input the bridge starts `codex app-server proxy` on demand and speaks WebSocket over the process's private standard streams. It never starts another Codex session, resumes history, writes to a terminal or exposes the App Server on a network port. A hook provides the local session and turn IDs. The bridge verifies the current daemon instance over local IPC and checks the saved sharing policy before dispatch. These IDs stay on the PC. The phone receives the display ID and a temporary grant ID.

For clients implementing the v1 control protocol:

- `snapshot.reply` and `reply.access.access` contain the current grant or null. The grant carries `sessionId`, `grantId`, `label` and `expiresAt` (Unix milliseconds). A Desktop grant also sets `queued: true`. Reject any ticket whose delivery mode disagrees with its grant. Invalidate old captions and actions on `session.retired`.
- Send `reply.prepare` with the displayed `sessionId` and `grantId`. Assign a fresh `prepareId` (32 lowercase hexadecimal characters) each time the editor opens or refreshes. Ignore replies for a different preparation. Include `acceptsQueue: true` only if the client can warn about late delivery and explicitly confirm it. The server replies with `reply.ready` containing the binding, `mode` (start, steer or queue) and a single-use `requestId` valid for at most 90 seconds. The optional `validForMs` is the remaining ticket lifetime when the bridge issues it. The web client counts conservatively from the start of preparation and keeps the draft when it requests another confirmation. A new preparation replaces the previous ticket. Treat `reply.unavailable` as read-only.
- Only after confirmation, send `reply.send` with that exact binding, mode and request ID plus `text` (1–2,000 UTF-16 units, nonblank plain text). The bridge rechecks the current turn and grant immediately before dispatch. CLI requests use `turn/start` when idle and `turn/steer` with the observed `expectedTurnId` when busy. Desktop requests use `thread/queue/add`. Approval and user-input waits, stale IDs, unavailable sessions and forks are ineligible.
- Read `reply.result` with its `requestId` and `outcome` (pending, accepted, rejected or unknown). After an interruption, query `reply.status` with the same request ID. Never resubmit the text automatically. The bridge keeps up to 64 outcomes in memory, scoped to the device. A submission matching a live grant and its expired ticket records a device-scoped rejection. A restart or evicted receipt can leave the outcome unknown. Check the original conversation before sending again.

Verified on Windows with Codex CLI 0.177.1 and a local shared daemon. The Desktop queue adapter also needs experimental queue and history support from the installed App Server. If no eligible target is available, playback continues. The PC and phone do not send tool approvals, commands or remote key events through this protocol.
