# Using Life OS

## Open the right instance

- Personal dashboard: `http://127.0.0.1:4180/personal-dashboard#compose`. Use your own account.
- Disposable preview: `http://127.0.0.1:4201/personal-dashboard#compose` when the demo process is running. The default demo login is `owner` / `personal-demo-pass`. Use sample data only. The preview contains changes before personal release approval.

## Chat, voice, and records

1. Start with “Show my seven-day weight trend” or “How much did I spend last month?”. Supported journal questions are answered locally. Composed views use validated, registered LEGO bindings.
2. Say “Log my weight today”, then answer with the amount (“86.9” or “86.9 kg”) and an optional short date follow-up (“yesterday”). The review shows the date and value; select **Save entry** to write it. Closing the review, or saying “never mind” while the mic is listening, leaves it unsaved. For two days, confirm each review separately.
   Short follow-ups stay inside the current request: “yesterday” changes the date, “86.9 kg” completes the amount, “add that too” adds the last journal topic to the canvas, and “never mind” clears a pending clarification.
3. Open **Profile settings → Reply voice**, choose an installed local English voice, and click **Try voice**. The choice applies immediately for that browser. Typed chat stays silent. Turn on **Speak replies to typed messages** only if you want those replies read aloud. Changing speech preferences does not require saving your profile.
4. To talk, click the mic icon. If offered, select **Set up on-device speech**, allow installation, and wait for readiness. Then click the mic again and grant access for the site. A pause submits the transcript. Life OS pauses mic capture while speaking and resumes it afterward. Use **Stop mic** to leave voice mode. If the browser cannot finish setup, typing still works and can read replies aloud when enabled.

## Dashboards

- Life OS shows the real stage while it works: **Planning the layout**, **Loading journal data**, then **Preview ready**. The previous view stays usable while the model plans.
- Use **7 / 14 / 30 days** above a composed view to change the range without another model call. **Compare 7 vs 28 days** reports observed coverage. Chart points are keyboard-readable: Tab to a point and use the arrow keys to inspect other days.
- “Add logged energy to this dashboard” revises the preview. “Remove the logged energy card” and “Move the weight chart below the weight table” are bounded edits.
- “Save this view” asks for a name. You can also say “Save this as Weekly check-in”.
- “What views are saved?” and “Open Weekly check-in” list and reopen saved layouts.
- “Clear canvas” removes the current preview. Saved views are still available.
- “Open Classic workspace” or “Open Standard dashboard” returns to the existing workspace. You can also use the Life OS header to reach the standard dashboard.
- The **×** above chat collapses the history. **Show chat history** or a new message opens it again.

## Private previews

When a request needs a missing verified LEGO, Life OS keeps a useful partial view and explains the gap. Select **Build verified private preview** (or ask the same thing again) to start the existing bounded private build.

- Chat reports the real lifecycle: **Queued for verification**, **Checking the candidate with the independent verifier**, **Verified preview ready**, **cancelled**, or **failed**.
- “check the build” reports the latest status. “cancel the build” works only while the build is queued; once the verifier has claimed it, the current view stays unchanged.
- A verified preview stays off until you explicitly select **Enable preview** or say “enable the private preview”. “turn off private LEGO” rolls back and restores the standard or saved dashboard.
- Repeating the same missing-LEGO request reuses the available artifact instead of starting a duplicate build. Failures or a verifier outage leave the current dashboard usable; retry after a failure starts one new build.

Native microphone capture still depends on your browser and recognition pack. The installed local reply voice is a separate setting. Public model requests and transcript handling must follow the workspace's configured data policy. Avoid pasting sensitive content into a synthetic or external-model demo.
