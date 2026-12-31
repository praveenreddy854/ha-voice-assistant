# Playback Verification

After selecting a video/song to play:

1. `wait` 2000ms for playback to start
2. `get_device_state` — check `media_title` and playback state
3. If `playing` and `media_title` matches expected content → take `get_latest_screenshot` and confirm the TV shows the playback before reporting success. If glare hides the text, a fullscreen picture plus the matching `media_title` is enough
4. If `paused` → `media_control` play, then re-check with `get_device_state`
5. If `media_title` unchanged or state is `idle` → selection missed. `get_latest_screenshot` to see what happened, then retry
6. **Never give up without trying `media_control play`** — Apple TV often loads videos in paused state
7. **Finish in the fullscreen player.** Do not `go_back` once matching content is playing. Leaving the player can stop a playlist after the current item. If you already left it, reopen the item with `click_select_button` and confirm fullscreen playback before `complete_task`.
