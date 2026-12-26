# StashRat user guide

[Home](../README.md) · [简体中文](guide.zh-CN.md) · [Download 1.0.0](https://github.com/W2doingnothing/StashRat/releases/tag/v1.0.0)

## Install and upgrade

Use Windows 10 or 11 x64 with [WebView2](https://developer.microsoft.com/microsoft-edge/webview2/). Choose the per-user `-windows-x64-setup.exe` installer or extract the entire `-windows-x64.zip` archive and run `StashRat.exe`. Run each ZIP from its own directory. Keep the installation separate. Source archives are for developers.

The builds are unsigned. Run `Get-FileHash .\StashRat-1.0.0-windows-x64-setup.exe -Algorithm SHA256` in PowerShell, substituting the ZIP filename if needed. Compare the result with the matching line in the release's `SHA256SUMS.txt`. Stop if the values differ.

**Back up before upgrading.** Quit from the tray. Make a private copy of `%LOCALAPPDATA%\X2TLocalVideo` and back up media and trash folders separately. Both packages use the same local settings and index. Run only one version at a time. Upgrade an installed copy in its existing folder. Removing it via Windows settings leaves your data in place. To roll back, exit, save the new data separately and restore the pre-upgrade profile and matching media before running the old build.

## Your first library

1. Choose 媒体库 → 新建媒体库, name a folder and enter the library. Preview existing files with 扫描此库 and confirm what to import, or use 导入本地.
2. Combine search terms, tags, folders and sorting. Select 保存筛选 to reuse this view. Try 未看且未评分 for unseen, unrated videos.
3. Local viewing works without online accounts. Use 下载中心 for media you have permission to save.

![Search and filter a desktop library](images/library.png)

## Features

- Download images and videos from X likes or post links, and from Telegram channels, message links, or Saved Messages. Telegram supports incremental scanning.
- Pause and resume downloads, retry failures, and verify files with SHA-256.
- Set Telegram to download up to eight files at once under Settings → Downloads and Automation.
- Import local images, videos, and comics. Browse, tag, search, group, and play media across multiple libraries.
- Move libraries while preserving their folder structure. Optionally store downloaded media in a single folder while keeping archive records in their original folders.
- Switch between light and dark modes and four rat icons. The app opens in the collection workspace. Classic appearance restores the previous interface and accent color. Privacy mode blurs previews. Windows DPAPI protects saved credentials.

## Library changes and random video

Sort by name, size, timestamps, duration, ratings or comic reading history. While StashRat is running, open Media Tools → File Status to review moved, missing or changed files. Reconnect offline drives before removing any records. A move outside the library may require manual relocation.

Desktop playback releases fullscreen listeners when a video is replaced or closed. This also applies to retries and random playback without preloading. No setting is required.

### Random playback controls

In 媒体库 → 随机刷视频 select libraries and click 开始播放. Use ↓ to skip. [Rating 0](video-ratings.md) requires confirmation. Restore an item in 垃圾库 before its 30-day retention expires. After that StashRat attempts to move it to the Windows Recycle Bin when running.

![Random player and ratings](images/feed.png)

| Action | Windows desktop | Phone or iPad on the shared page |
| --- | --- | --- |
| Help | Keyboard icon or H | 手势 in the standard view |
| Play or pause | Click or press Space. R restarts | Tap once. If prompted, tap to restore sound first |
| Previous / next | W / S, ↑ / ↓, wheel over video or mouse side buttons | Swipe down / up |
| Seek | A / D or ← / → skip 5 seconds, or 15 with Shift. Hold to repeat. The wheel over the timeline skips 5 seconds | Double-tap the left or right third to skip 5 seconds. Keep tapping for more |
| Find a time | Drag horizontally on the video and release. Hover to expand the timeline and drag for a time preview | Drag the video or timeline, then release. Move your finger up from the timeline for finer control. The preview follows your finger |
| Temporary 2× speed | Hold Space or the right mouse button while playing. Release to restore speed. A short right-click opens the menu | Hold for 2× at the current position, even on a fresh clip. Release to restore speed. Both progress bars follow playback. With too little buffered video, playback keeps its original speed until more data arrives or you release. |
| Sound | M toggles mute. Scroll over volume or hold Shift while scrolling to adjust by 5% | Tap the mute button |
| View | C toggles immersive mode. Move the pointer to reveal controls briefly. Double-click or press F for fullscreen. Esc exits fullscreen or closes the player | Double-tap the center to toggle clean mode. Guests stay in clean mode |

The shared feed has larger tablet controls and two columns of ratings in short windows. Rotating or resizing cancels an unfinished drag.

Random playback favors unseen and unrated videos. Preloading does not count as watching. Desktop and LAN accounts keep separate viewing histories. Clear history in Media Tools or on the mobile home page. A zero rating can move a video to the desktop trash library.

## Connect a phone

In 设置 → 媒体库与文件 → 局域网共享, choose the libraries to share, create a local account and turn on sharing. Start with 只浏览 for browsing without rating privileges. Keep the desktop running. Sign in at the displayed address on the same trusted network.

<img src="images/phone.png" width="270" alt="Browsing the shared library on a phone">

## Landscape comic reading on iPad

Open a comic on the shared page in landscape with at least 900 × 540 CSS pixels available. The cover appears alone, then pages 2–3 and 4–5 appear together. A thin line in a 6-pixel gap separates facing pages. An unpaired last page stays alone. Tap the center to show the toolbar and switch modes at the bottom. Portrait and narrow split views return to single pages without losing your place. The tap zones stay invisible while reading. Tab shows keyboard focus.

![Facing pages in a landscape tablet viewport](images/spread.png)

## Portable organization

In Media Tools → 整理清单 choose a library and export a new JSON file. Keep it private. Tags and collection names may identify you. After importing the same local files on another drive, choose the target library, preview the file and confirm. Matching uses content digests, never paths. The manifest (up to 32 MiB) includes local tags, ordered groups with covers and positive scores. Enable comic progress explicitly on both sides. Missing or conflicting updates and changes to shared tags or reading positions are skipped. Existing scores are preserved. This excludes media bytes, downloaded X and Telegram records, account data, file locations, free text bodies, watch logs and trash.

## Saved filters

In a desktop library, combine a query, tags, folder, sorting and the optional 未看且未评分 checkbox. Use 保存筛选 to name the combination. Changing any condition clears the selection so the same filter can be applied again. Reapplying it evaluates current desktop viewing records and library ratings before pagination. A group qualifies if a member matches. Filters are private to the local database and library. Privacy mode hides the controls. Delete obsolete filters using 删除筛选.

## Account resume

In a shared video preview or comic, open 账号进度 to compare positions. Save the current position or explicitly load the account position. See [LAN sharing](lan-sharing.md).

## Similar image review

In Media Tools choose a library and start 扫描相似图片. The opt-in trial compares up to 120 recent local still images using brightness differences, average color and aspect ratio. It shows up to 30 pairs. Compare the previews, dimensions, tags and library counts. Mark versions, ignore a pair or skip it for this session. Either mark hides the pair from later scans. Undo the most recent mark before leaving. No original is moved or deleted. Similar layouts may be false positives and large crops may be missed. The tool is hidden in privacy mode.

## Direct playback troubleshooting

If playback fails in a shared browser, check the network and reopen expired links. From 0.10.8 video previews retain the original decoder error during cleanup. For format and decode errors the app checks up to 64 KiB at each end of the authorized file for common MP4 codec declarations. These are hints. A damaged file or a browser without the required decoder may still fail. Try another browser or desktop playback.

## File status

![File status and relinking actions](images/tools.png)

Open Media Tools → 文件状态. Items being recycled or retained for 30 days are protected from relocation and cleanup. Open 垃圾库 to check expiry, resolve conflicts and restore. If a scanned item was previously removed, explicitly choose whether to associate it with the original library again.

In 文件状态, choose one library for bulk selection. Filter by status, select a page or all matching eligible items. Later arrivals are excluded from that selection. Clear the selection or switch filters to start over.

Use 批量重新定位 to search a chosen directory by content. Check the preview before applying. Multiple matches and external references require manual selection. Undo changes only the association and leaves files in place. Download archives and shared locations are protected.

**Clean missing records** checks scanned files again at confirmation and skips possible matches. It only unlinks entries and adds them to the library scan exclusions. Review affected groups first. Undo restores unchanged links, group order and covers. No disk space is reclaimed. Folder comics and drive roots require individual review.

In **Media tools → File status**, select a library and expand automatic import. Reminders are the default. Choose a folder or the whole library (drive roots need a subfolder), then wait for the baseline to finish. While running, including in the tray, the desktop registers new images and videos in place after at least 10 stable seconds. It checks again at startup. Use manual scan for existing files, comics and unsupported media. A shared library requires separate permission for automatic sharing. Pause keeps the baseline, disabling removes it without changing imported items.

## Duplicate files and LAN sharing

In Media Tools → Duplicate Files, select one or more libraries and start a scan. You can pause, resume, or cancel it. Results match identical content only, distinguish separate disk copies from shared references, and show items that were skipped. Scanning does not change any files. In single and batch reviews, select copies to **keep**. Keep at least one copy per group and review the list before confirming. Unselected copies are sent to the Windows Recycle Bin.

Share selected libraries with mobile browsers on the same LAN. Sharing is off by default and requires a named account. With HTTPS selected, StashRat generates a separate certificate authority on your Windows PC; phones need to trust only that PC's exported public certificate. Do not expose the share through public port forwarding. See the [LAN setup guide (Chinese)](lan-sharing.md) and [HTTPS guide (Chinese)](lan-https.md).
