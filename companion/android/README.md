# E-chan Companion for Android

A native preview for one private PC and one Android phone. The phone plays E-chan's voice, shows the matching caption and optionally renders the PC's avatar. A reply is an input to the original work session and can trigger tools with that session's existing permissions.

## Build

Use a trusted checkout, JDK 17, Android SDK Platform 36 and Build Tools 35.0.0. From this directory on Windows run `gradlew.bat testDebugUnitTest lintDebug assembleDebug`. On macOS and Linux use `./gradlew testDebugUnitTest lintDebug assembleDebug`. The debug package is `build/outputs/apk/debug/EchanCompanion-debug.apk`. Android 12 or later is required.

The build copies the local player, its license, the motion definitions and shared renderer code from the repository. No personal rig, signing material or pairing information belongs in source control. No phone connection is required to build or run the host tests.

## Pair

1. Connect the PC and phone to the same private tailnet. Use a trusted PC and a dedicated HTTPS origin. Keep the bridge loopback-only behind Tailscale Serve. Do not publish the service with Funnel.
2. Use the PC Companion controls to start the bridge and create a one-time pairing link. In the Android app enter the link, or enter the HTTPS origin and the separate 32-character code. The app accepts a root URL on a `.ts.net` host. Treat the link as private.
3. Tap **確認番号を取得**. Approve the device on the PC only after the displayed numbers match. Pairing the web viewer does not register this app.
4. Open **Companion → Shared sessions** in the running PC tray. Check each conversation you want to share. On the Android home screen, tap **セッション** and choose one session or **共有済みのすべて**. This listening selection applies to all connected companions. Changing it does not arm an output.

## Choose sessions

The tray shows the 64 most recently observed candidates and any older shared sessions. A hook supplies the workspace label. The PC also shows a short suffix of the session key to distinguish similar names. The phone sees a short alias such as `s2` and gets a row when activity arrives for a shared session.

**Auto-share new sessions** is off by default. Enable it only if future work can be shared with your paired devices. It adds newly observed sessions, including the first eligible event. Existing unchecked rows stay private. Turning off automatic sharing leaves existing shares intact. Uncheck a row to withdraw it and prevent automatic re-enrollment. A specific listening target stays selected. With no target, enabling a share from the tray or enabling automatic sharing selects all shared sessions.

The command line can make the same changes on a running bridge.

```sh
echan companion status
echan companion auto-share on
echan companion session off "agy:<session-id>"
echan companion session on "codex:<thread-id>"
echan companion auto-share off
```

Use the full keys from the local status. The older `echan companion share` command replaces the whole list. Sharing grants no permission to send replies.

On Android, **セッション** lists listening controls and **受信箱** lists recent replies. Use **名前を変更** to give a conversation a display name of up to 32 UTF-16 code units. Clear the field to restore the PC label. The PC saves this preference for the paired device. The original label and short ID remain visible in the list. Display names grant no access and do not change a reply destination.

Turn on the **ミュート** switch beside a session to silence its automatic playback on this paired device. The PC remembers this choice across reconnections. It leaves other devices and PC playback enabled. A muted arrival does not cut off a different voice. Its allowed subtitle waits for the current voice to finish, and the inbox retains each eligible reply under its normal limits. Tap **再生** to hear an available clip explicitly. Unmuting applies to future speech. A session outside the listening selection still receives state only.

## Listen

**一緒に出かける** requests phone playback with headphones. If the PC offers an avatar, Android first asks for overlay permission. After confirming the route, the app loads the model into memory and opens the ordinary protected overlay. You can listen without a model. Use **PC に戻す** on Home to close the overlay and send playback back to the PC.

Use **再生先** to choose an output. The default choice requires a headset route. Some Bluetooth speakers also advertise A2DP. Verify the actual device and keep private audio out of earshot during testing. A speaker requires a separate confirmation. Use **再生先 → PC に戻す** or **再生先 → 再生を保留** to change the route without closing the overlay. **停止** discards this device's current speech. **一時停止** retains the position within the bounded buffer. The volume mute under **設定 → ミュート** keeps captions and lip sync advancing for the whole device.

With **共有済みのすべて** and a compatible PC bridge, each phone plays shared replies in order. A paused phone holds its next voice while other listeners and the inbox continue. Changing the listening selection or unmuting a session does not start old replies. Removing a share invalidates replies already waiting for synthesis, even if you share the same session again. Captions must be permitted both when a reply arrives and when it is sent. New activity is checked for sharing when it arrives and again at dispatch.

The PC admits up to 64 hook events. Each ordered device has its own bounded playback queue. The phone reports progress once per second of playback and the bridge sends at most five seconds of audio ahead of the confirmed position. A full queue can slow admission or disconnect a stalled device. Playback completion and inbox receipts are separate, so declining output never marks an item as heard. A bridge or client without this extension retains its existing behavior.

The service feeds mono PCM to AudioTrack. Media3 manages playback controls and the media notification. The local WebView only renders the avatar. Tap **Live2D を表示** to fetch the authorized PC's model data into memory. The JavaScript and WebAssembly player come from the APK. Credentials and the socket stay native. Use only models you have permission to use.

A disconnect discards queued audio and requires a fresh output choice. Replays are explicit. The PC owns the bounded inbox, so clips can expire or be lost on a restart. The app stores its device credential encrypted with Android Keystore. To revoke access, remove the device on the PC as well as clearing the local registration.

## Float the avatar

1. While connected, tap **Live2D を表示**, then **浮かべる** in the portrait. This does not change audio routing or start the microphone.
2. On first use choose **設定を開く**, select **E-chan Companion** in Android's special access list and allow display over other apps. Return and tap **小窓を表示**. You can decline and keep using the regular app.
3. Switch to another app. Drag E-chan to move her. Pinch with two fingers to resize her. The app remembers the size and relative position on this device and temporarily fits it to the available space after rotation or while the keyboard is visible.
4. Tap E-chan to show or hide the controls. **開く** returns to Companion, **停止** discards the current speech, and **閉じる** dismisses just the overlay. The home screen also has **ここに戻す**. With an active output, double-tap to replay the last available clip for the displayed session. Hold the avatar to open a draft for that session if the PC has granted reply access. A change of speaker during the gesture cannot redirect the draft. These shortcuts are unavailable in the sample recording overlay.
5. **吹き出し** starts off. Turn it on only where others can safely see the text over your apps. It shows short previews of new captions from the selected shared session or all explicitly selected sessions. It never changes the PC's caption setting. **字幕なし** means the host has disabled captions. Turning the bubble off, ending floating or losing caption permission clears the preview. Locking the screen hides it and discards captions that arrive while locked. Unlocking does not replay the previous caption.

Only the small avatar rectangle takes touches, including transparent pixels inside it. The window does not take keyboard focus. Android can hide it on protected screens. Locking the phone suspends the window until unlock without changing playback. Disconnecting, hiding the model, revoking access, opening the reply editor or removing the task ends floating. It does not restart on a new connection. You can revoke the permission in Android's **他のアプリの上に重ねて表示** settings.

### Gestures and walking

**設定 → 自発的なしぐさ** controls local reactions and occasional idle expressions. A newly received event for a selected, unmuted session can prompt a glance, nod or surprised expression. Gestures yield to voice playback. No additional message text, network request or microphone access is needed.

Tap E-chan and switch **お散歩** on to let the ordinary floating window take short walks after a quiet interval. Walking starts off each time the overlay opens. Tap again and switch it off to stop. Touch, playback, visible caption bubbles and the keyboard pause movement. A walk never saves a new home position. Drag or resize to set the preferred position. The separate sample recording mode has no walking control.

## Reply

A receive-only bridge works without the reply extension. On a PC with the extension, share an active Codex CLI session with E-chan hooks enabled. Grant the connected Android device temporary access to that one session from the PC tray or with `echan companion replies allow "<device-id>" "codex:<thread-id>"`. Confirm the destination and the mode shown in the app. A busy turn uses **実行中の指示に追加**. Approval dialogs remain on the PC.

Desktop replies require a separate, explicit **Codex Desktop replies** grant from the PC tray or `echan companion replies allow-desktop "<device-id>" "codex:<thread-id>"`. Check the destination before tapping **順番待ちで送信**. Codex may receive the message later. E-chan tries to withdraw undelivered messages after 15 seconds or on revocation. A crash or a race with Desktop can still leave the message queued. If the result is unknown, check the original conversation before sending again.

Opening a draft leaves the microphone off. Use the keyboard or grant microphone permission in the reply screen. Select **日本語** or **English**, hold **押して話す**, then release and edit the draft. Only the final text you deliberately send goes to the PC. If the on-device recognizer or language is unavailable, use the keyboard. The PC voice language, including English or Mandarin, is independent of the phone’s input language.

A lost receipt can be queried without resending the text. If the outcome remains unknown, check the original conversation before sending again. Revoke with `echan companion replies off` when finished, including before leaving the CLI. Its server may retain a session after the terminal closes.

Normal windows and playback, including replays, are excluded from screenshots, screen sharing and playback capture. Visible avatar animation targets 60 fps. The renderer pauses while hidden. The live media session remains available between utterances until you stop listening or the route is interrupted.

## Record a sample overlay

A dedicated paired test source can advertise a single receive-only `recording-demo` session. Normal work sessions do not offer this mode. Only use a trusted test PC with non-sensitive samples.

Select the sample, enable captions, choose the phone's output, and load the avatar. Tap **録画用に浮かべる** and confirm **声と吹き出しを許可**. This enables the floating avatar, new sample bubbles and live sample audio for screen sharing and authorized recording apps. Companion never starts a recorder or turns on the microphone. Its own activity, including pairing and reply screens, stays protected.

In Pixel's screen recorder choose the entire display and device audio. Check other apps and notifications before recording. Close the floating window or lock the phone to end the temporary permission. A disconnect or change of source also ends it. Stop the system recorder separately. The fixture streams media over the private connection and does not install a model or a sound pack.

## Device checks

With the overlay active, try dragging to each edge, pinching, rotating the phone and showing the keyboard. Reopen the overlay to check the saved position, size and default-off bubble. Check tap, double-tap and long press as new speech arrives. Confirm that a long press never starts recording and dragging never opens a draft. Enable the bubble and send a fresh test caption. Check that the app beneath still responds outside the avatar rectangle. Check lock and unlock, opening Companion, stopping speech, closing the overlay independently of playback, then revoking special access.

Use nonsensitive sample replies first. Share three test sessions and mute one on the phone. Send overlapping replies, pause the first one, and confirm that the next audible reply waits. Verify the muted reply in the inbox and confirm a route change drops waiting audio. Test a quiet speaker, wired and Bluetooth routes, interruption, screen lock, rotation, and a change of network. Check that disconnection never replays old audio, that speech stops on unplug, and that microphone capture ends on leaving the foreground. Confirm the device has an offline language pack. Android versions can restrict new background playback after inactivity. A passing host test cannot measure physical output leakage or Bluetooth delay.
