# Dashboard Visual Design Specification

Scope: Dashboard pages, detail drawers, rich conversation content, light and dark themes, and desktop and mobile interfaces.

Runtime model selectors use the existing labeled controls and action row. For a model with no independent effort, omit the effort control. A catalog loading or failure state preserves the saved selection and uses an inline status with a localized Retry button on failure. Custom session models use the existing model row and one model-and-effort row per role. Each role offers a runtime default that hides its effort control. The rows stack using the existing mobile layout. The account check displays inline loading, unsupported-account, and retry states.

In AI engine settings, show a warning below the model controls when the live catalog excludes the saved default. Name the saved model and its effort when applicable, or use the editor label for a custom model. A failed live check displays an inline catalog error and a localized Retry button. The check leaves the saved selection available while it runs.

[Approved] In AI engine settings, the threshold follows the model when effort is hidden. At widths of 760 px and below, it sits below the model and aligns with its left edge. When a custom model shares its rotation threshold with a preset, a localized note below the input names that preset. The threshold confirmation uses the preset's display name. Undo and Save stay at the right edge. Save feedback starts on a separate full-width line below the buttons and is left-aligned at all widths. Howard approved this scope in OpenMax card `1790221316398` on 2026-12-15.

[Current] On desktop, when model effort is hidden, the model and threshold grid uses the same column widths and gap as the custom role rows. The model aligns with the planner model and the threshold starts at the planner effort column.

[Approved] The Dashboard follows one visual standard: a white page, white cards with a 1 px border and no shadow, near-black text, and black pill-shaped primary buttons. The top navigation and the page structure stay as they are. The design principles and sections 1–4 define the standard's colors, type, spacing, controls and dimensions; section 5 adds the Overview metric cards and the shared loading, empty and error states, and section 6 the phone rules. Pages migrate to the standard in stages. Until a page is migrated, its CSS keeps the previous values, and a change to an unmigrated page does not have to migrate it. A migrated page meets every [Approved] rule in this document.

[Approved] Rule status meanings: **[Current]** describes the interface as the code draws it today; **[Approved]** identifies implementation and review requirements. Where a [Current] rule names a size, color, height, or loading, empty or error treatment that an [Approved] rule replaces, it records today's code: a migrated page follows the [Approved] rule and keeps the rest of the [Current] rule's layout and behavior. Paragraphs without a status tag are read the same way: a size, color or height they name records today's code until their page migrates. All relative source links start from this file's directory; variable names help developers locate code, while the interface uses plain language.

## Design Principles

[Approved] Four principles (proximity, alignment, repetition, contrast) govern every page. Each comes with rules a reviewer can check.

- **Proximity: related things sit together.** Content about one subject stays together, and the gap between groups is clearly larger than the gap inside a group: 8–12 px inside a card, 16 px between cards, 24–32 px between page sections. A label and its value share a row, label left and value right. One card covers one subject. A description sits 4 px below the title it describes.
- **Alignment: everything lines up with something.** Layout spacing and regular control sizes use a 4 px grid; type sizes, line heights, borders, focus rings and radii follow their own tables (for example a 22 px message line height, 1 px borders, 2 px focus rings, 2 px chart radii). Content inside a card shares one left edge. Side-by-side cards line up layer by layer (title, number, chart, footer). Numbers use tabular figures; in tables, numbers align right and text left. Desktop mini charts share one height so card bottoms line up; on phones cards stack and have no fixed height.
- **Repetition: one kind of thing has one look.** Every metric card uses the card skeleton (section 5.1). Buttons have one shape, the pill. Status has one presentation: a colored pill badge with its word. A color always means the same thing (section 1.1), and a new chart picks its colors from that table. A control looks and behaves the same on every page, including search, dropdowns and switches.
- **Contrast: different things look clearly different.** Text uses only the type tiers in section 1.3, so hierarchy comes from steps between tiers, never from near sizes such as 15 px next to 16 px. Each screen has one most prominent element: the metric numbers on Overview, the messages on Conversations. Color goes only to things that carry meaning; everything else is black and gray. A row carries at most one red signal; a status dot and the status word beside it count as one signal, so a row with a red badge does not also turn its text or icons red. Text contrast is at least 4.5:1. A colored mark such as a chart segment or status dot always comes with text or a legend (for example “84% High” beside a usage bar, and an activity-bar legend in the table header).

## 1. Design Tokens: Consistent Appearance for Shared Purposes

[Approved] Each color has one role. A new chart or control first finds its role in the table below; a need the table does not cover is proposed as a change to this table instead of a local color. In light theme, layers are told apart by thin borders on the white page; in dark theme, by surface brightness and borders.

### 1.1 Color Roles

[Approved] Values are light / dark.

| Role | Light | Dark | Used for | Not used for |
|---|---|---|---|---|
| Primary text | `#1a1a1a` | `#f2f2f0` | Body, titles, values | — |
| Secondary text | `#646462` | `#b4b4b0` | Descriptions, label names, table headers | — |
| Tertiary text | `#6f6f6c` | `#969692` | Times, chart axes, placeholders | Body text that must be read |
| Primary action / text on it | `#1a1a1a` / `#ffffff` | `#f2f2f0` / `#1a1a1a` | Primary buttons, switches that are on, selected radios and option frames, native checks and radios, unread counts outside the conversation list | Charts, progress bars, activity bars |
| Accent (orange) | `#ee621d` | `#f0743a` | Only the underline under the current page in the top navigation | Buttons, switches, radios, charts, icons |
| Link (blue text) | `#175fc6` | `#6aa5ff` | Text links and keyboard focus rings | Charts |
| Data (chart blue), current / past | `#4b74e6` / `#c7d5f7` | `#7c9df2` / `#36415c` | How much and how full: cost bars, CPU, memory and disk meters, context usage | Anything that shows a state |
| Green: mark / badge fill / badge text | `#4fa04a` / `#d0f0ca` / `#1f5d17` | `#5cb352` / `#1f3b1c` / `#8ad97c` | States Busy, Ready and done; busy spans in activity bars | Decoration meaning “good” |
| Amber: mark / badge fill / badge text | `#e2b23a` / `#fbedb6` / `#6b4f00` | `#d9ad3c` / `#3d3215` / `#f5d26b` | Two uses: (1) states Waiting and Awaiting your answer; (2) warning when usage reaches 80% or more (the bar turns amber and the value gets a “High” label) | Other reminders, which use text first |
| Red: mark / badge fill / badge text | `#df5a57` / `#fde0dc` / `#b42318` | `#e06663` / `#4a1f1c` / `#ff8f85` | States Error and failed; the text of destructive menu items | A second red signal in the same row |
| Danger button: fill / hover / pressed / text | `#c9302c` / `#b42318` / `#a8201a` / `#ffffff` | `#ef5a4f` / `#f27a70` / `#f59a92` / `#1a1a1a` | Buttons for irreversible actions such as delete, only inside confirmation dialogs | States; ordinary buttons outside dialogs |
| Gray mark | `#b9b9b4` | `#5e5d5b` | States Idle and Asleep, one step lighter than the colored states | — |
| Avatars | Fills `#b19efa`, `#8fc3f5`, `#f5a37f`, `#7fd0a8`, `#f6cf6a`, `#f29bc0`; letter `#1a1a1a` | Same | Six light fills with a dark letter, assigned by name and the same in both themes (letter contrast at least 7:1); the conversation list uses one neutral avatar instead (section 5.2); an Asleep avatar uses the Light fill with a Secondary text letter, never reduced opacity | States, which the dot and badge beside the avatar show |
| Page / card | `#ffffff` / `#ffffff` | `#1d1c1c` / `#1d1c1c` | Page background; cards and panels, which the card border separates from the page | — |
| Light fill | `#f0f1ef` | `#2c2b2b` | Secondary buttons, recessed segmented tracks, loading placeholders, disabled buttons, Asleep avatars | — |
| Input fill / border | `#ffffff` / `#e3e4e0` | `#272626` / `#383837` | Text inputs and search boxes | — |
| Selected row fill / border | `#ffffff` / `#e9eae7` | `#2c2b2b` / `#3a3939` | The selected conversation in the list | — |
| Divider / card border / bar track | `#f0f0ed` / `#e9eae7` / `#ebebe7` | `#2c2b2b` / `#383837` / `#313030` | Rows and footers; card and menu outlines; empty part of meters | — |
| Conversation list / own message / AI message | `#fbfbf9` / `#f0f6fa` / `#fbfbf9` | `#1a1919` / `#1f2a35` / `#242323` | Conversation list column; message bubbles, each with a thin border | — |

[Approved] Contrast against the card surface (light / dark): primary text 17.4 / 15.2, secondary 5.9 / 8.2, tertiary 5.0 / 5.7, link 6.0 / 6.8; badge text on its badge fill 5.3–8.6; primary button 17.4 / 15.5; danger button 5.3 / 5.2; the High badge 7.7 / 11.6; an Asleep avatar letter 5.2 / 6.8. The amber and gray marks reach only 2.0:1 on white, so a mark never carries meaning without text or a legend.

[Current] Workbench runtime colors are separately working `#1b9d75`, idle `#82b9ac`, waiting `#d69b35`, and error `#db5252`. Usage chart series use `#0d9488/#6366f1/#d97706`; conversation chart series use `#35a998/#e1a33d/#4f8cf7/#e06b83/#aa79e8/#73859f`. Agent Fleet quota bars change color continuously with the remaining proportion and must not become fixed success/failure colors. The table above does not yet cover multi-series charts or quota bars; these keep their current colors until their own rule is added.

Host details use the existing account quota grid for named pools, with separate five-hour and seven-day readings and reset times. Each row wraps on narrow screens. Overview uses the primary weekly reading.

### 1.2 Where the Current Values Live

[Current] Today's values are spread over three overlapping sets: the theme files, the workbench `--wb-*` set and the rich-content `--c-*` set. Migration maps each role in section 1.1 to one shared variable and removes the duplicates. The table shows where today's values live.

| Purpose | Current token / core value | Exact source |
|---|---|---|
| Panels, subtle borders, hover backgrounds | `--wb-panel/line/line-strong/hover` | [wb.css lines 4–11](../public/css/wb.css) |
| Sunken, selected, and input surfaces | `--c-surface/sunken/raised/input-bg` | [wb.css lines 44–57,111–119](../public/css/wb.css) |
| Primary/destructive actions, soft status backgrounds, description text | `--c-primary/danger/on-fill/ink-meta` and related tokens | [wb.css lines 59–80,104–129](../public/css/wb.css) |
| Status-card outlines (error, waiting, working) | `--c-danger-outline/warn-outline/success-outline` (state color at 40/45/40%, both themes) | [wb.css lines 81–84](../public/css/wb.css) |
| Card, button, filled-button, selected-block shadows | `--c-shadow-card/btn/fill/thumb/xs` | [wb.css lines 86–94,130–138](../public/css/wb.css) |
| Base and overlay shadows | `--shadow-card`, `--shadow-card-hover`; none in either theme (cards use a 1 px border) | [Light theme](../public/themes/light.css), [dark theme](../public/themes/dark.css) |
| Main radii and spacing | Radii 12/8/4 px; spacing 4/8/16/24/32 px | [style.css lines 10–18](../public/css/style.css) |
| Rich-content radii and padding | Radii 6/8/12 px; padding 20 px desktop, 16 px mobile | [wb.css lines 35–42](../public/css/wb.css), [conversation.css line 1448](../public/css/conversation.css) |
| Charts and quota bars | Series, axes, tooltips, and continuous-color formulas | [Usage](../public/js/wb/usage.js), [conversation charts](../public/js/wb/conversation-charts.js), [quota](../public/js/wb/instance-strip.js) |

### 1.3 Fonts and Typography

[Current] Body text uses the local Inter variable font, with Chinese falling back through system Chinese fonts. Monospaced content uses JetBrains Mono, falling back to system monospace when absent. [Font declarations](../public/css/style.css) and [font references](../public/index.html) are the maintenance entry points. Headings balance their line breaks and paragraphs avoid a lone last word.

[Approved] Text uses five sizes, plus one phone-only size. No other size is used, including chart ticks, badges and monospace text. The sizes are measured from the references: Intercom for body and supporting text, the Beautiful UI chat for message text.

| Size / line height | Use |
|---|---|
| 12 / 16 px | Supporting information: times, chart axes, status badges, counts, version numbers |
| 14 / 20 px | Body text, tables (header and cells), button and input text, card descriptions and footers |
| 14 / 22 px | Message text in the conversation stream on desktop (AI replies and message bubbles): the body size with a looser line height |
| 16 / 24 px | Card and section titles, conversation titles, dialog titles; on phones, the message body and every input (message, search, rename), so focusing an input does not zoom the page on iPhone |
| 24 / 32 px | Page titles, on desktop and phone |
| 40 / 44 px | Metric card numbers, used only in metric cards |
| 32 / 36 px | Metric card numbers on phones; the only phone-only size |

[Approved] Weights:

| Weight | Use |
|---|---|
| 400 | Body text, descriptions, metric numbers |
| 500 | Values in label/value rows, option names, links |
| 600 | Titles, buttons, status badges, the current page in navigation |

[Approved] Metric numbers use the regular 400 weight. Table headers use the same 14 px size as cells and are told apart by the secondary text color. Gray text has three tiers (primary, secondary, tertiary; section 1.1); the tertiary tier stays at or above 4.5:1 in both themes. Numbers use tabular figures.

[Approved] CSS declarations and inline styles in HTML and JS take font size, weight and line height from shared variables. Numeric values belong in the shared token definitions. Inherited sizes, zero for hidden labels and the font face's supported weight range (a font descriptor) are exempt.

### 1.4 Spacing, Radii and Shadows

[Approved] Layout spacing uses multiples of 4 px: 4, 8, 12, 16, 20, 24, 32 and 40.

| Spacing | Use |
|---|---|
| 4 px | Title to its description |
| 8 px | Legends, label to value |
| 12 px | Between controls in a row, between groups inside a card |
| 16 px | Between cards; phone page margins |
| 32 px | Between page sections |

[Approved] Card padding and the gaps inside a card are in section 5. Values such as 10, 14, 18 and 22 px move onto this scale during migration. Safe-area formulas, chart geometry, 1 px graphic-alignment adjustments and negative margins that enlarge phone hit areas are not rounded.

[Approved] Radii:

| Radius | Use |
|---|---|
| 2 px | Chart marks |
| 8 px | Small blocks; in the conversation area, header buttons, the desktop Send button and the work line's focus ring |
| 12 px | Cards, menus, message bubbles, the conversation composer |
| 16 px | Dialogs, phone bottom sheets |
| Pill (999 px) | Buttons, inputs, search, segmented tracks and their options, badges |
| Circle | Avatars, status dots |

[Approved] Cards and panels have a 1 px border and no shadow. Only layers that float above the page have a shadow: dropdown menus, dialogs, hovered cards and the desktop conversation composer, which floats over the messages. Selection side lines and focus rings keep their meaning and are not replaced by shadows.

## 2. Control Dimensions and Same-Row Alignment

[Approved] Buttons, inputs, search, dropdowns, dates, and segmented controls on the same row use the same height and are vertically centered. Compare the segmented control's **outer track** with other controls' outer frames; the inner selected block is inset by the padding. Heights within each row must be equal, with vertical centerline deviation no greater than 1 px.

[Approved] Heights:

| Control | Desktop | Phone (760 px and below) |
|---|---|---|
| Buttons, inputs, search, dropdowns, dates, segmented outer tracks | 36 px; small variant 32 px | Visible 32 or 36 px; inputs and search 44 px |
| Icon-only buttons | 36 × 36 px, always square | Visible 32 or 36 px |
| Table rows | 64 px | — |
| Hit area of anything tappable | — | At least 44 × 44 px |

[Approved] On phones, a control whose visible frame is smaller than 44 px extends its hit area to 44 × 44 px without growing visibly, and adjacent hit areas do not overlap. Measure visible geometry and hit geometry separately. On phones, a row that contains an input or search box is 44 px high throughout: buttons, dropdowns and segmented tracks on that row are also 44 px, so its heights stay equal; other rows use the phone sizes in the table above. A switch on a row is aligned by its centerline. Multiline inputs and multiline options are not compressed; textareas grow with their content.

[Current] On desktop the message composer is the raised bar of section 5.2 (at least 52 px high, with a 34 × 34 px Send inside its 8 px padding). On phones its input is 44 px high, the attachment button's visible frame 40 × 44 px and the circular send button 44 × 44 px.

[Approved] On phones these visible composer sizes stay; the attachment button, like the microphone (section 5.4), extends its hit area to at least 44 × 44 px.

[Approved] When top navigation and detail tabs already occupy separate rows, adjust them only if they are misaligned with other controls on their row. After wrapping, check each actual row separately; do not offset individual controls to compensate for a particular language.

[Approved] The AI engine dropdown and Set as default button share the regular desktop height. At phone widths the dropdown fills its row, and the button or Default badge moves below. In the mobile conversation header, busy/idle activity pills retain their existing visible dimensions (22 px high); a transparent extension provides a centered 44 px-high click target matching navigation controls. Measure visible geometry and hit geometry separately for this exception; do not enlarge the visible pill to 44 px.

## 3. Control Families and Interaction States

[Approved] Controls are implemented with native HTML, CSS and JS, without a UI framework, and follow the WAI-ARIA Authoring Practices patterns for keyboard behavior. Every control works with the keyboard. Keyboard focus is a 2 px ring in the link color with a 2 px offset; a text input shows focus by turning its border into the same blue ring.

| Family | Appearance | Behavior |
|---|---|---|
| Buttons | Pill-shaped, 14 px text at weight 600. Primary: primary-action fill. Secondary: light fill, no border. Ghost: transparent. Text link: link color, no frame. At most one primary button per area | Hover darkens slightly. While busy, a spinner replaces or precedes the label, the button keeps its width and `aria-busy="true"`, and it cannot be pressed again |
| Danger buttons | The danger-button colors in section 1.1 | Only inside confirmation dialogs |
| Disabled controls | Disabled buttons use the light fill with tertiary text, without opacity (the conversation Send button before anything is typed is the one exception, section 5.2); disabled switches fade to 50%; disabled fields keep their value readable | When a permission is the reason, the reason is written next to the control where it can be seen (for example “Requires owner” beside a switch), not only in a tooltip. Disabled text is exempt from the 4.5:1 rule |
| Switches | On is the primary-action color (white in dark theme), never orange | Takes effect immediately; Space toggles; clicking the label toggles |
| Segmented controls | Pill-shaped recessed track in the light fill; the selected option is a raised card-colored pill with a thin outline | Switches a view; Left and Right arrow keys move the selection |
| Radio options (question cards) | Option cards; the selected option has a primary-action frame and dot | Arrow keys move the selection |
| Inputs and search | Pill-shaped; Input fill and border; tertiary-text placeholder | Focus turns the border into the blue ring |
| Filter dropdowns (for example All states) | Pill button; a floating menu with a 12 px radius and a shadow; the selected item has a check | Enter, Space or Down on the button opens it with focus on the selected item (the first item when none); Up and Down move; Enter or Space chooses, closes the menu, shows the choice on the button and returns focus to it; Escape or Tab closes; Escape returns focus to the button; a click outside closes |
| Action menus (⋯) | Same menu; no selected state; a destructive item comes last, in red text, below a separator | Same keys; choosing an item runs it and closes the menu; a destructive item asks for confirmation first |
| Status badges | Pill with the state's badge fill and badge text, 12 px at weight 600, always with the state word | Passive; not focusable unless it is an actual button |
| Counts and small tags | Neutral gray fill, 12 px | Passive |
| Tooltips | Small label in the primary-action colors | Only for icon-only buttons; appears after 0.3 s of hover and on keyboard focus; adds information but never holds something the user must know |
| Icon-only buttons | 36 × 36 px | Always have an accessible name; same focus ring |
| Dialogs | Native `dialog`, 16 px radius, shadow | Opens with focus on Cancel; Escape closes; the page behind cannot be used; on close, focus returns to the control that opened it |
| Top navigation | Current page: weight 600 and the orange underline, the only orange on the page | Desktop at the top; phones use the bottom bar (section 6) |
| Chart pieces | States use green, amber, red and gray; quantities and usage use chart blue; usage at 80% or more turns amber | Activity bars draw only busy, waiting and error spans, not idle. Every mini chart has a text equivalent: a legend, a percentage or screen-reader text |

[Approved] Segmented controls never use a solid accent-colored selected background. [Shared rules](../public/css/wb.css) lines 1597–1633 define the current colors; geometry follows section 2.

[Current] In Settings, a confirmed engine upgrade, session-mode switch, default-engine change, or model and effort save disables its button while the request is pending. The loader replaces an existing button icon or appears before the label. The busy button has `aria-busy="true"`, and the loader stays visible without rotating when reduced motion is requested. During a session-mode switch only the chosen segment shows the loader and both segments are disabled. AI engine model settings feedback wraps below its action row. Other results wrap beside the associated control. Success clears after five seconds, and a failure with its reason stays until retry. Engine feedback is visible while that engine is selected. The upgrade button stays busy through Core restart admission. The upgrade result and any restart failures share one notice. See [Settings action styles](../public/css/wb.css) and [action feedback](../public/js/action-result.js).

[Current] Check controls are 16 × 16 px, with 4 px checkbox corners and fully round radio buttons; selected marks use icon masks. Conversation activity uses a 13 px spinner and three 4 px thinking dots; working-status dots have a breathing animation. Corresponding rules already disable these effects for reduced motion.

[Approved] Confirmation dialogs are titled with their action ("Switch session mode", "Uninstall terminal observer") and use the names shown on screen, never internal values such as `single`/`multi`. The red destructive confirm button is only for deleting, revoking, clearing revoked keys, uninstalling the terminal observer, removing a machine, detaching session hosting, and actions that interrupt running work (switching the default engine or the session mode, restarting a session, and upgrading an engine with affected or unverified running sessions). Saving default models, effort, idle reclaim or the time zone, restarting services for the time zone, upgrading with a known empty affected-session list, and disabling the terminal observer use the primary button. Approved (TG topic 5950).

[Current] The conversation delete confirmation (not the draft one) shows one unticked option, 「先中断正在进行的工作」 / “Interrupt current work first”, between the text and the actions; its 16 px checkbox and label use the body-small size with an 8 px gap. Ticking it stops the running work at once and cancels queued messages for that deletion, and every retry of the same deletion keeps the choice without asking again. While such a deletion runs, the row reads 「正在停止当前工作并删除…」 instead of 「正在等待当前工作结束并删除…」.

## 4. Icons: One Set and Clear Click Targets

[Approved] Navigation, actions, and states use the same icon set; do not use emoji as UI icons. Emoji in message bodies are outside the scope of UI icon replacement.

[Current] The [local icon set](../public/css/wb-icons.css) uses SVG masks with Lucide geometry, a 24 × 24 drawing coordinate system, round caps and joins, and the surrounding text color. No new icon package is loaded at runtime. [Icon helpers](../public/js/wb/plain-text.js) use this same set.

[Current] Regular stroke width is 1.75; small checkmarks use 2.5. The old SVG with stroke width 2 in the sound switch is currently hidden. Measure visible icons and transparent hit areas separately; icon size alone does not determine mobile touch usability.

[Current] Retain current visible icon sizes: regular 16 px, small 13 px, arrows 12 px, input actions 18 px, menus 20 px, mobile navigation 22 px. Retain the checkmark stroke-width exception as well. Icon-only actions retain accessible names; decorative icons are hidden from assistive reading. Selected states must use more than color alone.

## 5. Layout: Readable Content and Discoverable Actions

### 5.1 Overview Metric Cards

[Approved] Below the page title, Overview shows three metric cards in one row, followed by an All groups card that holds the group table and its count:

- **Groups:** running groups out of all groups, a status share bar with its legend (Busy, Waiting, Error, Idle, Asleep), and a footer naming the groups that need attention.
- **Cost today:** cost since midnight with its change versus yesterday and 24 hourly bars (earlier hours in the past shade, the current hour in the current shade) when that data is available, and a footer with the last seven days' cost.
- **System:** CPU, memory and disk meters, and a footer with the session pool.

[Approved] The All groups table header carries the activity-bar legend, and each row has a screen-reader summary of its activity. A context value at 80% or more turns its bar amber and shows a High label. On phones the cards stack in the same order. How a card shows data that is not available yet (such as the change versus yesterday or the hourly bars) is decided when Overview migrates.

[Current] The Groups share bar and legend show the runtime states that currently have groups (Working, Starting and Stopping in the waiting colors, Idle, Unknown, Sleeping); the state counts have no error state, so groups with problems are named in the Needs attention footer instead of an Error segment. Cost today has no change versus yesterday (no such reading exists); its description names the scope with the instance's UTC offset at the start of the day (Since 00:00 (+08)), so a daylight-saving change later that day does not relabel it. The hourly bars come from the 24-hour usage series, which counts whole UTC hours, so the bars are the UTC hours that overlap today in the instance time zone: usually 24, 23 or 25 on a daylight-saving day. In a half-hour zone each bar is a whole UTC hour, so the first one also covers the last half hour of yesterday; its tooltip and the axis show the real range (23:30 to 00:30). Later hours and hours without a reading are a flat track; on a day with 25 bars, the first bar drops out of the 24-hour series in the day's last hour and shows as such a track. The axis reads 00:00, 12:00 and 24:00 when the bars are exactly the day's 24 hours, otherwise the first and last hour edges. If that read fails the chart area stays empty and keeps its height so card bottoms line up. The Groups card scrolls to the All groups table, Cost today opens Usage, and System opens the Host status panel.

[Current] The title row holds the time-range dropdown (last 60 minutes or last 6 hours) and Host status at its right. Under the title one secondary line says whether the page is live and when it last updated (a green dot and Live · updated with the time in seconds; an amber dot and Not updating with the last update time when the Overview read fails, including the first read). A failed search alone does not change the line, and it stays empty until the first read answers. Run mode and account quota are in the Host status panel; sign-in failures and rate limits stay in the attention notices. The All groups card has a title row (title, group count, a caption naming the time range, the activity legend at the right), a filter row (search, a running/asleep dropdown, and Auto name as a quiet text button because it opens a dialog), column names, and the rows: letter avatars, a state badge with the elapsed time beside it and any flags as plain text below it, and an activity track that is always drawn. Only busy, waiting and error time is coloured, and the legend uses the badge words (Working, Waiting, Error); idle and not-running time is the bare track, and an incoming message is a short tick across it. The technical view shows context as a short bar with its percentage.

[Approved] Every metric card has five layers, top to bottom:

| Layer | Rule |
|---|---|
| Title row | 16 px at weight 600, single line with an ellipsis; a chevron at the right, always kept, shows that the whole card opens a page |
| Description | 14 px secondary text stating the number's scope (for example Running now, Since 00:00); single line with an ellipsis |
| Number | 40 px at weight 400 (32 px on phones); a unit in 14 px secondary text; an optional small trend beside it (for example ▲ 18% vs yesterday) |
| Mini chart | One chart, 60 px high on desktop so card bottoms line up. States use a share bar with a legend, quantities use small bars, usage uses thin meters |
| Footer | Above a divider, one most useful detail: label left, value right. The label does not shrink; the value stays on one line with an ellipsis, and its full text is in the tooltip and the screen-reader text. Everything else lives on the page the card opens |

[Approved] Card geometry: padding 20 px top, 24 px left and right, 16 px bottom on desktop; 16 px on every side on phones. Radius 12 px, 16 px between cards. Inside a card: title to description 4 px, description to number 12 px, number to chart 20 px (16 px on phones), 8 px inside the chart, chart to divider 16 px (12 px on phones), divider to footer text 12 px.

[Approved] The whole card is one link. On hover its border darkens and the chevron moves 2 px right; keyboard focus shows the 2 px blue ring; screen readers hear one sentence (for example “Groups: 4 running of 9. Open groups”).

### 5.2 Conversations Page

[Approved] The conversation list column is titled in the 16 px title size, semibold. From 761 px wide (desktop layout) the column is a fixed 336 px and does not shrink, and the conversation area is at least 425 px wide. Hide list and Refresh in the list heading are 32 px ghost icon buttons, like the conversation header's, and New is a 36 px button. When the header row is short of space, the long title is cut with an ellipsis first; the New button does not shrink. Conversation names (medium weight) and previews are single lines with an ellipsis. The selected row has a light gray fill (7% of the primary text color over the list background) and a 3 px primary-text bar at its left edge, without border or shadow. Mine rows show a letter avatar, every one the same neutral avatar (Light fill, Secondary text letter, a 1 px divider ring; Origin shows its mark the same way); External rows keep their channel's icon. An Asleep conversation shows Asleep as tertiary text after the name, without a badge fill; the row is not faded with opacity. The unread count is a Secondary text fill. Mine and External are two light pills without a track, the current one in the Selected row fill and border; the name search shows a magnifier inside its pill. On phones the list runs edge to edge under the top bar: rows start 16 px from the screen edge, and the line above Mine / External spans the screen.

[Approved] From 761 px wide the page sits flush under the top bar, edge to edge. The conversation header puts the title and subtitle on the left; the activity, the live-updates state (a 6 px dot, green when connected and amber otherwise, with tertiary text), Search and Images and files as 32 px ghost icon buttons in tertiary text, and Group details as a white 32 px button with a 1 px border ring and 8 px corners are centred across both lines. While the conversation list is shown, its Hide list button sits before the list title; once the list is hidden, a Show list button takes its place at the start of the conversation header. Where the header actions are icon-only (narrow desktop and side-panel layouts), Group details is an icon button too. Messages read as a document: one centred column up to 640 px wide holds the messages and the composer. AI replies are plain text in the reading size (section 1.3) without avatar or card; a question, chart or other framed block keeps its own frame. The owner's messages, and other people's, are a Light-fill bubble with 12 px corners and no border, without avatar or name for the owner. One line holds the time, the author and the delivery status, with Read aloud, Quote and Copy before the time: under the owner's bubble at its right; under an AI reply at its left, shown on pointer hover or keyboard focus and taking no space (on devices without hover it stays visible, at its right end on phones). A folded message's Show all / Collapse sits on its own row below the folded text, or at the right end of the time line in an AI reply on a phone. A delivered message shows only Delivered; the full wording is in its tooltip and read to screen readers. Message tables span the reply with horizontal rules in the divider color only, Secondary-text column names and the text flush with the reply's edges; headings inside a message are 16 px semibold with 8 px below. The composer is a raised bar at least 52 px high with 12 px corners and a 1 px border; the messages fade out over 24 px above it. Its placeholder reads only Message your agent; the Enter and Shift + Enter keys, paste and drop, the upload limits and the stored-before-delivery note stay for screen readers without a visible line, and only a retry hint shows under it. When nothing is known about the engine or model, the AI configuration chip, plain secondary text without a fill, reads Model instead of a dash. On phones the composer is one rounded bar holding Attach, the field and a round Send, on the page background without a line above. Send is a primary square with 8 px corners on desktop and a circle on phones, with an up arrow, the same while nothing has been typed yet (it then does nothing), and the disabled Light fill when it cannot send for another reason.

### 5.3 Loading, Empty and Error States

[Approved] Every card, list and table handles these states the same way: first say what happened, then offer the next step.

| Case | Treatment |
|---|---|
| First load | Gray placeholder bars with the same shape and height as the real content |
| First load failed (nothing loaded yet) | The placeholders give way to an error explanation and a Retry button, for example “Couldn’t load groups. The Dashboard can’t reach the agent right now.” |
| Refresh failed with earlier content | The earlier content stays; one line above it says so and offers Retry, for example “Couldn’t refresh · Showing data from 2 min ago” |
| Nothing exists yet | One sentence and an optional next step, for example “No conversations yet” with New conversation |
| A filter leaves no results | Say that the filter caused it and offer Clear filters, for example “No groups match ‘billing’” |
| Sending failed, then retrying | The message stays in place, with Not sent below it and a separate Retry; while retrying it shows Sending… |

[Approved] Placeholder bars wait only for content (a page, list or card loading for the first time); spinners wait only for the result of an action (send, save, submit). The two are never mixed. A page with content is never cleared: a failed refresh uses the third case, and a successful background refresh shows nothing. “Nothing exists yet” and “a filter leaves no results” use different copy, and the second always offers Clear filters. An error explanation says what failed and what it affects; Retry is a secondary button; one failure shows one message, never a stack of notices.

### 5.4 Page and Feature Rules

[Current] On desktop, hover or keyboard focus reveals Copy beside Quote for ordinary sent and received messages. Copy uses the message’s readable text, including attachment names. The action shows a checkmark and Copied for two seconds after success. Clipboard errors show a localized text-selection instruction.

[Approved, zylos-core #2155 §8] Speech appears only when `GET /api/capabilities/v1` reports the capability available. With speech-to-text, an 18 px microphone icon button sits before Send at the control height (on phones a transparent button with a 40 × 44 px visible frame like Attach and a hit area of at least 44 × 44 px), only while the composer is writable. Clicking starts dictation; while listening the icon becomes Stop in the error color, and starting or finishing shows the spinning loader (static with reduced motion). During dictation the input is read-only and Send is disabled; the input's own text is transparent and an overlay aligned to it draws committed text in the normal color and not-yet-final text muted, so interim words appear inside the input. Only committed text enters the draft; unfinished words are dropped when dictation ends. Switching conversation or leaving the page cancels dictation and keeps what was committed. With text-to-speech, agent replies get a 13 px Read aloud icon before Quote, revealed with Quote on hover or focus (on phones it sits in the message’s ⋯ menu, section 6); it shows the loader while preparing, Stop while playing, and one reply plays at a time. Read aloud speaks the reply's readable text without code blocks or Markdown markers. Dictation errors show one localized line in the composer's notice area; a read-aloud error shows as one caption-size line in the error color beside that reply's Read aloud button on desktop and in that reply's metadata row on phones, so it stays visible after the ⋯ menu closes and where the conversation has no composer.

[Current] On desktop, the live conversation activity area reuses the AI message avatar, author and time styles, with the same avatar and body columns. It has no quote action or delivery status. Its time is the later of the recorded activity start and the anchor message timestamp, so it never precedes the message immediately above it. The activity start comes from `working.main.since`, otherwise `working.since`; queued input uses the presentation's unanswered-message start, child-only work can use its subtask start, and handled input uses `awaiting.since`. A newer incoming message or interim reply advances the header time to that anchor's recorded timestamp when the activity started earlier. It uses the instance time zone, never the browser's current time, and adds no timestamp storage. The header is removed with the activity area when nothing remains to show.

[Current] Conversation activity marks for new messages, system instructions, scheduled tasks, other messages, and subtask starts align their 13 px icons and text with the step grid's icon and text columns. They have no separator lines and retain the pale label background, 10 px radius, 12 px description text and existing colors. Long labels stay on one line with an ellipsis within the activity width, including at 390 px.

[Approved Howard Dashboard 2026-11-26] Long content in the conversation stream folds through the shared fold ([fold.js](../public/js/wb/fold.js), `.wb-fold` in [wb.css](../public/css/wb.css)); a page that needs a fold reuses it rather than writing its own. Which messages fold, and how far, follows the next paragraph. The AI's live work shows as one line, a button with the state, the elapsed time, the current step (the running tool, nothing between steps) and a chevron that points down, without a time line of its own (on phones its touch target is 44 px high); a click opens the steps under it and turns the chevron up, keyboard focus stays on it while it opens and closes, and it closes again when the conversation page is left, another conversation opens or the activity ends. Opened, the steps show a window of about seven step rows (25 px each) with the newest at the bottom, and the waiting line (such as thinking) stays below the window, outside the fold. The cut edge fades to 15% opacity, at the bottom for a message and at the top for the steps. Cut content always shows a worded toggle, so a glance tells there is more; it is muted regular text, a quiet aid rather than an accent action (Howard, Dashboard 2026-11-26). Under a message it reads 「展开全文 ▾ / Show all ▾」 and 「收起 ▴ / Collapse ▴」 in the same place once unfolded. Above the steps it is a row 「› 前面还有 N 步 / › N earlier steps」 (N counts the steps mostly above the cut; the half-faded row at the edge counts as shown) that reads 「⌄ 收起 / ⌄ Collapse」 once unfolded. The toggle is a button, so it is the keyboard path; a click on folded content also unfolds it, but a click that ends a text selection does not. Collapsing scrolls the content back into view when its top has left the screen. Content that fits shows whole without a fade or toggle. While the steps are folded, a new step slides in from below over 220 ms; with reduced motion it appears without movement. Messages and steps fold again when the conversation page is left or another conversation opens, and the steps fold again when the activity ends. The fold changes only presentation: the message's full text stays in the page for copying and search.

[Approved Howard Dashboard 2026-11-29/30, revised 2026-12-28] Messages fold by kind, not by author, with the same shared fold ([conversation-folds.js](../public/js/wb/conversation-folds.js) holds the rules). The owner's messages, the AI's replies and every message on the external page fold once their text is taller than 24 of its own lines (the `--conversation-fold-lines` height in [conversation.css](../public/css/conversation.css), at most about 528 px of body text on desktop and 576 px on phones), fading into their bubble or the stream; text that fits shows whole. Folding takes only the message's top-level text: a table or code block inside it folds with the text and scrolls sideways once opened, while charts, attachments and cards keep their full controls. An AI reply that arrives while the conversation is shown stays whole until the conversation is left; a message with a choice, confirmation or form card never folds. Messages to or from another channel take the relay fill (the secondary background with a 1 px border, never a warm tint) in both directions under their 「收到 · X / 发出 → X」 label, and keep their avatar and label on phones. A scheduled task's run (a Dashboard row starting with 「[Scheduled Task: <task id> #<run>]」) is drawn as a received relay under 「定时任务 / Scheduled task」, without the marker line, the scheduler's trailing 「---- After completing this task, run: …」 instruction or a delivery state; with technical detail on, its stored row shows under it as the original message; it cannot be quoted or annotated and is treated as the owner's message for activity. In the owner's conversations, messages beside the owner's own exchange (relays, scheduled-task runs, and messages to or from another channel, in Origin also the rows of other channels) fold into one row in the oldest one's place, a single one as well as several in a row (except those with a card): one muted line of small text without a fill, reading 「1 条内部消息 / N 条内部消息 / 1 条其他渠道消息 / N 条其他渠道消息 / N 条内部和其他渠道消息」, where they come from (at most two names, then 「等」) and the time span, cut with an ellipsis when too long, and a chevron that points down (on phones its touch target is 44 px high). Clicking it shows the messages whole, without a fold, and the line reads 「N 条内部消息 · 收起 ▴」. A run the owner opened stays open as it grows; a folded one takes new messages without opening. Jumping to a quoted message inside a folded run opens the run first; seeing the folded row counts as reading its newest message; the external page's conversations are not grouped. On phones the row spans the stream; on wider screens it lines up with the bubbles. Everything folds again when the conversation page is left or another conversation opens.

[Current] The workbench consists of a top bar, instance status, notices, main content, and right-hand details. The desktop top bar is 56 px; navigation moves to a new row when space is insufficient. The scheduled-task drawer is 480 px wide and positioned according to the actual top-bar height. Settings has separate navigation and content areas.

[Current] The memory browser has file-tree and content columns, with a base file-tree width of 220–300 px. The conversation sidebar is 320 px wide with a 260 px minimum; rich-content cards have a 720 px maximum width. Old top-bar spacing in root styles does not represent the final workbench layout; include later-loaded styles when checking the actual result. With technical detail on, the group backlog and resident file size cards above the memory browser start folded to their title line on every page load, including a refresh; the whole title line is a button with an expand arrow and `aria-expanded`, and each card opens and closes on its own. The open state is kept only while the page stays loaded (switching to another page and back keeps it) and is never stored. In multi mode the memory backlog lists each group with its count of delivered conversations awaiting daily memory dreaming. The memory tree and group details show the corresponding group counts. Single mode shows the Origin backlog only. An aged backlog is one whose oldest pending conversation is more than an hour past the Dream scheduled to read it (the next local day at the Dream hour); while daily dreaming is turned off no backlog is aged, and the counts are still shown. The plain summary reports whether conversations are waiting to be stored. An open backlog card's list is at most 280 px tall and never more than a third of the window (`min(280px, 34vh)`); it scrolls inside the card, with Load more inside that scroll area, and keeps its scroll position when the card is redrawn; the two cards keep their own heights, and the file tree and viewer below take the remaining height at desktop and phone widths.

[Approved] Each conversation-list row shows its group's state as a dot on the lower right of the row avatar, in the color the conversation header uses for that state ([conversation-presence.js](../public/js/wb/conversation-presence.js)): working (including starting) in the working green, idle with no dot, waiting (queued messages, also on an offline group) in the muted gray, and blocked (signed out, rate limited, recovering, stopping, or an offline group whose start failed) in the waiting amber. The dot is 11 px with a 2 px edge in the row's background. An offline group shows no dot and an Asleep badge after the name; a group whose state cannot be read, a blank draft, and every group except Origin in single-session mode show no dot. Screen readers hear the state after the row text. The list reads the running groups, the offline groups with queued messages and the instance's runtime health when the page opens and on each `groups` or `instance` stream event; reads never overlap, a change during a read is read once more a second later, and a failed read removes every dot.

[Current] Overview derives its global notices from the independent instance, counts, and compact group resources. Account authentication is shown once per engine, including when there are no running groups; supervision pauses, rate limits, full capacity, channel failures, unreadable data, and offline start failures retain their independent meanings. Offline start-failure notices use the group's display name and open its canonical detail. Running rows provide one compact current-action observation: the active tool takes precedence, and without a tool the Overview shows the latest received message excerpt or its receive time using the existing presentation. Raw tool arguments and full received content remain in group detail. The no-response flag is independent of primary state and exposes its recorded start time; Fleet uses the flag count and start evidence for its no-response indication.

[Current] Fleet cooldown clocks wait for the first instance metadata response, then use the instance time zone (UTC fallback when the reported zone is unavailable). A time-zone correction repaints the cards even during pointer hover. Terminal history entry headers and session labels share the same instance-local date and minute format. Memory budget rows for identity and references display character and estimated-token usage against the startup display limits, with a warning at 80% of either dimension. Their bars use the larger fraction; over-limit text explains the startup display consequence. At desktop and phone widths, budget labels and wrapping usage values share the first row, with the bar and status on separate full-width rows. Every budget bar spans the same card width, independent of its value or status text. Other file sizes retain B/KB/MB with 1024-based arithmetic. Default AI settings hide the entire effort field, including its label and select decoration, when the selected model has no effort options. The cache-hit chart marks each finite daily value with no finite neighbor, including zero and values separated by missing days. Contiguous values remain lines and missing days remain gaps.

[Current] Mode-blocked timestamps, technical state/flag tooltips and API-key creation/last-use clocks use the instance time zone, including when their wire values are UTC ISO strings.

[Current] The instance mode comes from the core session-mode status object. CPU and memory tooltips name their measurement source independently as host or container, since an unlimited container can use a host measurement for either resource. Visible percentages keep their existing compact icon-and-number format. Version settings use the installed and available versions for the selected engine and Zylos.

[Current] Canonical group detail shows the observed model and effort, the running CLI version, and a readable restart-needed explanation when an installed CLI or configured runtime, model, or effort change is awaiting restart. Technical detail additionally shows the installed CLI version and available update. Target actions stay disabled until canonical detail has loaded; a confirmed stopped Origin retains its existing restart action. Optional stored-message and configuration read failures show their own source error without replacing the group detail. These facts come from group detail; Overview rows retain the approved compact list contract. Settings loads only the bounded running rows' details to display override provenance and preserves an unknown result when a detail cannot be read.

[Current] Group detail for a group other than Origin in multi-session mode adds a Stop action (power icon) after Restart. Its confirmation uses the primary button because a default stop waits for the current work and does not interrupt it. After the stop is accepted, the button stays disabled and the header says the group is waiting to stop until that run is replaced or ends, or for five minutes; the page keeps this only in memory, so a reload or another browser does not show it. Once the supervisor fences the run, the state pill shows stopping as well.

[Current] The group configuration editor starts with a single Follow global default switch, its label before it, above the AI engine, model, and effort controls. AI engine sits on its own row above model and effort. In group details, model and effort share a 2:1 row above 760 px and each fill their own row at 760 px and below; labels use the 14 / 20 px body size in the 500 control weight. In the conversation's AI configuration popover (380 px wide, a one-line title, the switch row set off by a divider line), engine, model and effort are stacked at full width with 12 / 16 px secondary labels, the fields are 36 px high (44 px on phones, where the popover is a bottom sheet), and Cancel comes before Save at the right. All three dropdowns use the shared Dashboard style and fill their field. The engine and model dropdowns show concrete effective values rather than per-field Follow global default entries: when Follow global default is on, they display the current global default engine, model, and effort while remaining selectable (when the model explicitly has no effort options, the effort field is hidden). Changing any engine, model, or effort control turns Follow global default off and marks the session as customized; changing values back does not turn Follow global default back on. Turning the top Follow global default switch back on is the sole path back to following the global default, previewing global defaults and resetting both runtime and model overrides on save. When the catalog is unavailable, the model field accepts a typed model ID. The form has one Save and one Cancel.

[Current] A running group uses one restart confirmation for the whole form. The editor stores any change that does not affect the current run first. It shows the save result and the separate restart result reported by Core. If the second write fails, it shows the setting already saved alongside the error.

[Current] Workbench engine labels use the registered product names Claude, Codex, and Antigravity. Fleet quota bars identify the engine the quota belongs to. A newer peer’s unknown engine ID appears with its first letter capitalized.

[Current] Cards and tables distinguish hierarchy through heading rows, borders, and whitespace. Empty states, errors, and loading hints belong in their page's content area; see section 5.3 for loading, empty and error states, section 7 for copy and section 3 for loading appearance.

[Current] Overview separates running and offline groups with the existing segmented-control family. The mutually exclusive primary status and independent queue, blocking, capacity, start-failure, unreadable and no-response flags share the row's status area; flags stack or wrap within that cell. Loading more offline rows preserves the loaded depth on refresh. Fleet cost summaries and cards show today and seven-day costs; they have no session-cost cell or tooltip. Instance cards omit Origin child-agent badges and counts, model, effort, context percentage and rotation threshold in both plain and technical views; they require no Origin-detail request for those removed displays. Offline groups waiting for capacity keep the readable waiting-slot explanation in plain detail. Group details show today and seven-day usage; the Usage page includes the weighted cache-hit curve alongside the existing charts. In the Usage summary, the cost total's muted "Including Other $X" line folds open, with a trailing 13 px chevron that turns down, to one caption row per caller (components by name, memory dreaming, conversation naming, inference without a component, other callers by name, unlabeled) with its cost right-aligned in tabular figures, behind a 2 px line rule. It starts folded, keeps the reader's choice while the page stays open, and folds again when the page is left or another instance is chosen; at 390 px the rows span the card with costs under the number. An answer without the breakdown or with nothing to split shows the plain line; one without `otherCost` shows no line.

[Current] Idle reclaim settings are editable in both configured session modes unless an environment override makes them read-only. In single mode the value applies to Origin; instances awaiting mode migration remain read-only.

[Current] Status cards (the drawer's Now card, attention items, the schedule error card and warning rows) carry a full 1 px outline in the shared status-card outline tokens (§1.2) instead of a colored bar down one side; a working Now card adds a faint green fill and green tool icons. Selection side lines on selected rows are unchanged. In a task's delivery history, successful bars use the delivered green and running bars the idle color, matching the list cells. (Howard, TG topic 5950 msg 9721)

## 6. Responsive Layout: Tasks Remain Usable on 390 px Mobile Screens

[Approved] The 390 px mobile interface must not have unintended overflow, clipped text, or obscured actions. Check touch targets separately from visible graphics; wrapped toolbars must still satisfy same-row height and centerline requirements.

[Current] At 760 px and below, bottom navigation shows Overview, Chats, Usage, and More. With another agent configured, Fleet appears first and takes the place of the Agent Fleet row in More. More lists Schedule, Memory, Components & skills, Settings, and, when applicable, Agent Fleet, followed by the Technical details and Dark theme switches; a row is hidden while its page is unavailable. More stays selected on pages without a bottom-bar entry, such as Schedule, Memory and Components & skills, and the top bar shows the current page title. The Terminal observer opens from session group details in Technical details mode on desktop and mobile.

[Current] At 760 px and below, Schedule opens to Overview (statistics, seven-day deliveries, and the upcoming timeline). Tasks shows the filters and list, and its tab displays the total task count. Both tabs share the New task action when editing is allowed. Touching a timeline dot or band shows its task label beside it; a dot at either end of the timeline shows whole. Tapping the label opens the detail. At wider widths, both sections are visible together. Mouse and keyboard activation open the detail directly.

[Current] At 760 px and below, the Components & skills view switcher uses short labels (in English Components, Denied and Skills; the Chinese labels are already short and stay the same) and its options share the width by their content (label and count); wider screens keep the full labels. A label that still does not fit ends in an ellipsis instead of widening the page, and the count never shrinks.

[Current] Task names in the Schedule list use a muted terminal icon for scripts and a muted message icon for prompts. The icon matches the name's font size. The subtitle aligns with the name and shows the first command line in 10.5 px JetBrains Mono for scripts or the first prompt sentence in the regular caption font. Long names and subtitles truncate with an ellipsis.

[Current] The task list also shows a scheduled script's timeout. Its detail shows the full command in a read-only monospace block that preserves newlines and wraps long lines. A default timeout is labelled as such, and the Content section appears when a failure prompt is present. Script actions include pause, resume, and delete according to task state. Edit and reschedule-and-re-enable appear only for prompt tasks.

[Current] More → Settings opens a full-width list of sections in desktop order. Each row has a section icon, title, short description and chevron, with an unsaved price count when applicable. The row and the square Back to sections button each have a minimum 44 px target. In a section, the Back button and title stay under the top bar while the page scrolls. Returning to the list keeps unsaved changes. Agent Fleet displays instance status and layout controls. Machine management is available in Settings under Other machines. Conversation focus mode hides the workbench top bar and bottom navigation; the message input area handles safe areas and keyboard space separately.

[Approved] At 760 px and below: cards stack with 16 px page margins; page titles are 24 px, metric numbers 32 px, and the message body and every input 16 px, while other text keeps its desktop size. Every tappable element has a hit area of at least 44 × 44 px (section 2); inputs and search are 44 px high. On the phone Overview page, Host status sits to the right of the page title. The More panel closes on a tap on the scrim, on Escape, on choosing an item and on a second tap on More; while it is open, focus moves into it and Tab stays inside; when it closes, focus returns to More. A message's actions (Copy, Quote, Read aloud) sit behind one tappable ⋯ in its metadata row instead of relying on hover; the menu lists only the actions currently available for that message. Retain negative margins that enlarge phone hit areas; preserve existing page behavior for wrapping and grouping entry points.

[Approved] Existing conversations with group details expose the same AI configuration editor beside Send on desktop, above the compact footer for external channels, and in a bottom sheet on phones. On phones, focusing the message input expands the composer to a full-width input row and an attachment, configuration and send row below. Closing the editor or leaving the composer restores the single row. External channels show the configuration button in a 40 px footer plus any safe-area inset. The button uses the group detail summary, and both surfaces reread saved settings. Read-only groups can open the editor with Save disabled. The summary names where the settings come from: "Global default:" or "Override:" before the configuration.

[Current] A new conversation (draft, multi mode) shows the same button and editor beside Send. The selection stays in the composer only and is sent with the first message; nothing is saved before that, and a reload or closing the draft forgets it. The editor's primary action reads "Use this configuration". The summary reads "Global default: <engine> · <model> · effort <effort>" until something is chosen and "<engine> · <model> · effort <effort>" after; an engine chosen alone shows that engine's global model and effort. While the first send's outcome is open, the button shows the configuration that send carried and is disabled. A send refused because the configuration is no longer valid keeps the text, shows the reason and opens the editor. Single mode and principals that cannot write show no button on drafts.

[Current] The Dashboard home-screen entry opens in standalone mode. The app uses the existing page background tokens for browser theme colors and paints the iOS status-bar area as part of the page. The phone shell and conversation header absorb the top safe area within their own surfaces. Navigation, the composer and bottom sheets absorb the bottom inset, and the settings list and sticky section title sit between the safe-area-aware top and bottom bars. On wider screens, including landscape phones and tablets, the desktop header and page content also respect the safe area. Header fitting measures the usable row inside its padding, and full-width detail panels keep controls inside the left and right insets. These insets supplement the existing control and spacing values.

[Current] Dedicated layout references: [mobile navigation](../public/js/wb/mobile-navigation.js), [workbench media queries](../public/css/wb.css), [conversation media queries](../public/css/conversation.css). For fixed input areas, also check safe areas, visible height, back actions, and keyboard opening. Intentional internal scrolling in charts or tables must stay within their containers.

[Current] On phones, Settings' price and key tables keep every column and scroll sideways inside their card. While columns are still hidden to the right, the right edge fades out ([scroll hint](../public/js/wb/scroll-hint.js) sets `data-more-right`); scrolled to the end, the fade is gone. Markdown tables in conversation messages scroll inside their own box, with cells at their natural width up to 18em, so a wide table does not squeeze its cells to one character per line. Text fields, number fields and dropdowns are 16 px on phones (section 1.3), so focusing one does not zoom the page.

[Approved, TG topic 5950 msg 7034] At 760 px and below, ordinary AI replies fill the message stream. Plain text and Markdown use the stream surface, while forms, choices, charts and other rich blocks keep their own cards. The single metadata row follows the content with the time, the active quote marker and the ⋯ action that holds Copy, Quote and Read aloud (section 6). The working area also drops the avatar and author and places its time below the activity. AI reply text supports native selection, and swiping left still quotes it.

[Current] Multi-series conversation time charts use a wrapping HTML legend below the plot. The series buttons use the regular control height (section 2) and keep the series swatches. A crossed-out label marks a hidden series, and the last visible series has a disabled button. Show all appears while any series is hidden. The data disclosure lists every series. When a chart repeats a series key, each button controls its own series by position and the selection lasts only while that chart is open.

[Current] Line charts label each visible series' last value 9 px right of its last point. When lines end close together, the labels are spread to keep their centres 15 px apart, in the same top-to-bottom order as the lines, centred on where the lines end and kept within the plot area. A moved label gets a 1 px leader in its series colour from the edge of the end point to just before the text; leaders are drawn beneath all labels. Labels that do not collide stay level with their points. When a chart has a right-hand y axis (a second unit), the room for the labels lies between the plot and that axis, so the axis ticks start right of the labels. With more than one unit each tick names its unit, so an axis title that would only repeat the unit is left out; a set y label stays, with its unit, and duration ticks keep the unit title.

[Approved, OpenMax forms 1790221373553 and 1790221373634] Metric tiles show the label, the current value with its unit, then the earlier value (labelled 旧值 / Previous unless the sender names it) and the change with its arrow and period. The arrow and number use neutral text colors; only a sender-set assessment adds the success, danger, warning or accent color, and a missing value shows “—”. Read-only diffs show one file per card: change badge, path (old → new for a rename), +added −removed counts, optional summary, then hunks headed `@@ −old +new @@`. Text is literal (HTML is shown as text), wraps instead of truncating, keeps empty lines, and `omittedRows` adds “N more lines not shown”. When the card is at least 720 px wide it defaults to side by side with a small segmented toggle for inline; narrower cards show inline only and have no toggle. The choice is remembered per block while the page stays loaded, so a narrow-then-wide window returns to it, and a reload restores side by side. Inline, a replaced line shows as a deleted row followed by an added row. Diff cards have no other actions.

[Approved, OpenMax topic msg 1790221456654] When a composed message is narrower than 560 px, `columns` rows collapse to one column, except a row whose direct children are all metric tiles, which keeps two tiles per row. Three tiles show as two, then one at half width; an all-metric sidebar row shows two equal tiles. Any other direct child keeps the row to one column, including a section that holds metrics and a block shown as unsupported or that failed while rendering. Wider messages are unchanged.

[Approved, TG topic 5950 msg 7034] On touch-first phones, touch and hold a message you sent to open a popup by the bubble with Copy and Select text. A tap outside closes the popup. Copy feedback appears below the bubble. Select text opens a full-screen view with the formatted message body and native text selection. Quote and attachment cards stay in the conversation. Copy still uses the readable Markdown source. The back action and browser Back close the view at the same conversation scroll position. Messages sent by the user retain their bubble layout, and internal message cards retain their own appearance. Desktop pointer behavior remains available in narrow windows.

[Current] External inbound messages with a display projection show the sender's words, the quoted reply when present, and localized original-channel attachment labels. The message card uses the existing details fold below the body. It starts closed and opens to show the stored content as text. Its label is “Technical details” in English and “技术详情” in Chinese.

[Current] With a detail drawer open, the remaining Overview board uses stacked rows through 1399 px so search and range controls do not overlap the drawer. At 390 px, primary status and flags wrap inside the existing grid cell without widening the page. The running/offline selector retains the approved segmented-control dimensions and focus states. Status pills wrap long labels and duration within their existing width, including untranslated keys while a language pack is unavailable.

[Current] Technical group detail retains its folded diagnostic evidence for starting, stopping and unknown states, and for blocked, waiting-slot, start-failed or unreadable flags. A diagnostic flag can coexist with an idle or working primary state; it does not replace that state.

[Current] Fleet defaults to cards and remembers the selected view in the browser. Both views show twelve machines per page, with this machine first and the others in the order the server returns (registry order). At phone widths, the top bar shows the page title and the main heading remains available to screen readers. The summary shows counts and costs across all pages. A click anywhere on an online card or list row outside its own controls opens that machine's Overview, at desktop and phone widths; problem rows, buttons and links inside keep their own action, and a click that ends a text selection opens nothing. Online cards take the accent border on hover. Offline names are text and their cards retain Refresh status. At phone widths, list rows pair the machine name with its state and place group count, condition, quota and today's cost directly below. The online row is one link target. Desktop list host metrics appear with Technical details.

[Approved Howard Dashboard 2026-11-26] Every machine has an avatar: its uploaded picture, or the first letter of its name on its fleet colour ([machine avatar](../public/js/wb/machine-avatar.js)). Fleet cards show a 32 px avatar before the name and list rows a 24 px one; the status dot sits on the avatar's lower-right corner, and an offline machine's avatar is greyed. This machine's card is marked only by the 「本机」 tag beside its name, with no second 「本机」 line. A machine opened from the fleet shows a 20 px avatar before its name in the desktop header. The conversation page header shows no machine avatar at any width, as in the approved conversation mock; the subtitle names the channel. 换头像 opens a crop dialog in the shared modal: drag and zoom the picture inside a circle, see it at the three fleet sizes, and save a 256 × 256 square cropped in the browser. Dashboard stores the avatar as WebP when conversion succeeds. At 600 px and below the dialog is a bottom sheet. There is no remove action; a new upload replaces the avatar.

[Approved Howard Dashboard 2026-11-27] Settings starts with this machine's identity entry above the sections: its avatar and name, with the address and the zylos version on two lines below, each cut with an ellipsis when too long, opening the 「本机名称和头像」 section. That section has a 「本机名称」 card (改名 in its header) and a 「本机头像」 card with a 56 px avatar (换头像, or 上传头像 while there is none, in its header, plus a note that the first letter is shown). Other machines starts with this machine's address, followed by the other machines, whose rows show 20 px avatars in place of the server icon. A machine opened from the fleet hides Other machines but keeps the identity entry, describing that machine: its name, the address this machine's fleet reaches it at, and its zylos version. Its section is titled 「名称和头像」: the 「名称」 card has no 改名 and shows, between its header and the name, a lock line 「只能在 X 本机上改」, because the server takes a new name only locally; the 「头像」 card changes that machine's avatar through this machine's fleet proxy, disabled when this machine reaches it with a read key. (Howard Dashboard 2026-11-27: avatar only, not the name.)

[Current] Settings' long lists (session hosting, existing keys, other machines, and the model price table) share one style: the total beside the card title, a search box once there are more than 8 rows, 8 rows a page, 「上一页 / 下一页 · 第 x / y 页」 below while there is more than one page, and 「没有匹配的结果」 when the search finds nothing. Leaving a full page keeps the list's height, so the buttons stay in place on a shorter last page or result. These lists keep rows in the page so values typed in them are still saved. In the price tables, a built-in model whose price differs from its built-in price shows a restore button (circular arrow) where custom rows have the delete button; it puts back the built-in price, which then follows built-in price updates again. Saving stores only the rows that differ from the built-in prices. The three group lists in Defaults share the same search, paging, and empty-state controls. Their counts stay visible when folded, and groups are fetched one page at a time when opened ([paged list](../public/js/wb/paged-list.js)).

[Current] Fleet summary labels and diagnostic rows wrap within their cards at desktop and mobile widths, preserving full counts and explanations. Multi-session local cards share Overview's channel send-failure/restart, start-failure, rate-limit and unreadable-data observations. Overview and Fleet unreadable group notices show the display name (or group key) and the localized status-unavailable phrase. Raw reason codes appear only with Technical details enabled and are inserted through text nodes. Channel notices describe the instance and do not link to a group.

[Current] At 390 px, a group name on Overview wraps to at most two lines before it is cut, and in the Schedule task list the next run sits at the right of the task name's row, with the schedule rule on the row below. (Howard, TG topic 5950)

## 7. Copy: Preserve Factual Distinctions Without Exposing Development Processes

[Current] Conversation and plain group activity use the same localized step labels. Progress commentary is muted; Claude text is progress when a tool step follows before the turn ends, and Codex uses its commentary phase. Final replies remain message rows instead of generic activity rows. Consecutive completed steps with the same label and outcome show a repeat count and the sum of their durations. Completed Codex steps use only a recognized activity and, where appropriate, a safe basename, never command lines or output. Reading a skill is labeled as reading, not using it. Technical group activity keeps its event view.

[Current] Overview account items include the seven-day quota reset time and remaining duration only in hover tooltips, without adding on-screen text. Local host details show account quotas after the host and pool sections, reusing `wb-ip-card`, heading icons, and `wb-kvs`; each account with a future reset time gets one row, in the same order as the Overview account items. Within each account, remaining quota and reset time occupy separate lines; older records add a third line naming the recorded basis. Each line stays intact, except that reset time may wrap between its duration phrase and parenthesized timestamp when space is insufficient. Neither part splits, and neither is truncated. Join duration components with non-breaking spaces; use the instance time zone, and omit missing, invalid, or expired reset times.

[Approved] User-facing interfaces use understandable status words and do not show development-plan numbers or internal jargon. Visual consistency must not alter delivery or execution facts; error codes must not be the only explanation.

[Current] Copy comes from [general Chinese](../public/i18n/zh.json), [workbench Chinese](../public/i18n/wb.zh.json), and the corresponding [general English](../public/i18n/en.json) and [workbench English](../public/i18n/wb.en.json). Preserve the business distinctions below; layout must not remove interpolation, counts, or actually available actions.

| Category | Current actual copy and distinctions to preserve |
|---|---|
| Connection | Conversations use “实时更新已连接 / 正在连接… / 更新可能有延迟” (the page keeps reading by polling while live updates are not connected); these do not imply that work is in progress. On a phone the notice is one quiet line under the header, starting under the title, not a coloured band, and the header has no connection dot (an amber dot in the list means a blocked conversation) |
| Runtime | “忙碌 / 空闲 / 等待 / 启动中 / 未运行 / 运行中 / 未知 / 异常”; the legend uses “空闲（运行中）” |
| Supervision paused | When the restart-request file is unreadable, show “监管已暂停新动作” (supervision has paused new actions) in the existing Overview attention area and Fleet card reason slot, using the warning color in both places; remove it when the file becomes readable again. Pausing new actions does not mean that the currently running session is unhealthy; preserve the existing runtime-status text and color |
| Login | “未登录 / 状态未知 / 已登录”; do not label every logged-out state as offline |
| Work display | “正在工作”; scheduled tasks use “正在执行定时任务” on desktop and “定时任务” on mobile; preserve background subtask counts |
| Delivery stage | “已入库 · 待投递 / 已入库 · 投递中 / 已投递到运行会话 / 已入库” (delivered shows the short “已投递” under the message, with the full wording in its tooltip and for screen readers); stored does not mean delivered, and delivered does not mean task complete |
| Failure and verification | “已入库 · 投递失败，不会自动重发”“已入库 · 认证拒收，不能重发”“状态待核对 · 请先核对再决定重试”“未入库 · 已保留输入”; short and full versions are not mechanically interchangeable |
| Scheduled tasks | Distinguish task status “已失效” from delivery result “送达失败”; do not group them as the same failure |
| Empty and unknown | “选择一个记忆文件查看内容。”“本机还没有定时任务”“没有符合筛选的事件”“暂无对话” are distinct empty states; unknown usage must not display as 0 |
| Actions | “刷新”“核对投递状态”“刷新状态”“刷新记忆目录”“应用” describe different actions; do not replace them with one word to achieve equal widths |

[Current] When the initial Overview request fails and no data is available, show “数据读取失败” (data read failed) only in the list area, reusing the `wb-attention-item wb-attention-problem` error card and `alert` warning icon, with a text contrast ratio of at least 4.5:1 in both themes. The error card and search-toolbar content share horizontal margins: 16 px on desktop and 12 px on mobile; preserve loading and successful empty states. If a refresh fails after data has been loaded, retain the previous data in the list and report the failure in the top bar. A successful request with no groups shows “暂无活跃组” (no active groups), not a read failure; other issues remain visible in the bar.

[Current] Overview groups keep their displayed order while the page is open. New messages update displayed rows in place. A compact “N groups have new messages” button above the group rows uses the same horizontal margins as the group selector. Opening the list, switching sides, or activating that button reads the first page in the latest order. Both sides load additional rows on demand. The Terminal Observer picker also offers additional running groups on demand, using the standard button alongside the group selector.

[Current, TG topic 5950 msgs 7486, 7540, 7593, 7628, 7817] The conversation sidebar places name search and the new-activity notice above its scrolling rows. Both tabs load more rows at the bottom. On phones the list reads top-down too, Origin first and then the newest, with the Mine / External switch above the bottom navigation. On hover-capable desktop layouts, an eligible row replaces its timestamp with an ellipsis button on hover, keyboard focus, or while the menu is open. On phones and devices without hover, the button is visually hidden until keyboard focus and remains available to assistive technology. Hold an eligible row with touch or pen for about half a second to open its actions. Moving the pointer first leaves the gesture to scrolling or swipe-to-delete. At widths up to 760 px the actions reuse the header menu’s bottom sheet. At wider widths they open beside the button or the held row. Either tab offers Pin or Unpin where supported, and deletable Mine rows use the existing confirmation from Delete. Swipe-to-delete, deletion status, and retry remain on the row. Pinned rows, including Origin, show a 12 px pin icon in tertiary text after the name. Pinned rows follow the same activity order as ordinary rows, newest first, and cannot be reordered by hand; Origin stays fixed first (Howard, Dashboard 2026-11-30). Touch retains scrolling and the existing phone swipe-to-delete gesture. Search results follow activity order and show the pin. A message sent from the open page moves its conversation to the front of its section (pins or ordinary rows) without adding to the notice. Other activity updates rows in place; a row that would move within its section counts in the notice. The notice refreshes the list in its current sort order and uses singular and plural wording in English. Unread dots appear in Mine only, at the right of the preview line directly below the timestamp. The preview truncates before the dot. In Mine, an inbound Dashboard message has the “You:” preview prefix and an eligible inbound message from another channel has the “Received:” prefix. Outbound Mine previews show the message text alone. The message stream opens at the unread divider when present, and its down arrow jumps directly to the latest page. The down arrow hides once the reader has reached the start of the latest message (its top is above the stream’s bottom edge) or the stream is at the very bottom, and a message counts as read once its start or its end is in view; the stream still follows new content only while it is at the very bottom (Howard, 2026-11-29). The unread dot, message count and divider use outgoing Dashboard replies to the open conversation's own address after the saved read position. This includes Origin in both session modes. The divider sits above the oldest qualifying reply. Hosted messages and internal relays leave the badge and divider unchanged.

[Current, Howard, Dashboard 2026-11-28] On every page except login, the browser tab title prefixes the number of this machine's unread Mine conversations, as in “(3) Zylos Dashboard”, and is plain with none; the number is the Mine summary's `unread_conversations`, which reflects replies to each conversation's own Dashboard address and is shown on the App's machine row, it counts this machine also while another machine is viewed through Fleet, and a failed read keeps the last title.

[Current] Ordinary conversation push failures reconnect the conversation subscription with backoff. An established stream reconnects directly; only a failure before opening needs an admission-status probe. Only an explicit HTTP 429 admission response opens the ordinary stream while conversation polling continues; the page periodically retries the conversation subscription. Reconnect timers, admission probes and subscription changes retain their lifecycle ownership.

[Current] Chat history remains usable when optional group status has no reading, including newly created groups not yet in the snapshot. Existing historical imported groups use canonical detail to read their catalog-backed status. A same-conversation refresh preserves an unfinished readiness catchup and retries it immediately through the existing scheduler; it does not wait for the fallback polling interval or carry the hint into another conversation.

[Current] A cancelled inbound message has a neutral close icon and the localized Cancelled label in the message status row. Its delivery state is final, so the row has no status-check action.

Claude rotation settings label the threshold as a percentage of the model window. Settings show any compaction warning or missing-estimate explanation in the save result. Group details show a running session's warning next to its configuration.

[Current] The AI engine card lists each engine and its sign-in state in one dropdown. It opens on the saved default, which is identified in the option text and with an adjacent Default badge. Selecting a different engine shows Set as default and switches the version and model settings shown. A successful switch moves the badge in place. A rejected switch shows the Core error beside the dropdown and keeps the selection available to retry. Model settings keep separate drafts and save or undo only the selected engine’s changes.

[Current] Saving a default engine or model refreshes the running groups and their overrides before choosing whether to ask. If running sessions inherit the default engine, saving a different engine opens the restart confirmation with the affected count. With a complete list and zero affected sessions, the card saves directly. The saved result appears next to the engine selector and shows each rejected or unverified immediate restart with its session name and Core reason. Long names and reasons wrap inside the card.

[Current] Group settings and the conversation quick editor show the server command and a Check again button when a newly selected engine is installed on demand and its version has never been read. The note follows the engine field and its button wraps to the next line when space is limited. The command wraps at spaces, with a group key wrapping internally only if it exceeds the line width. Save becomes available when the selected engine is found. The existing group setting remains valid if its engine cannot be found.

The AI engine dropdown initially shows State unknown for engines without a health record. Check sign-in appears below the dropdown when any engine lacks a health record. Pressing it checks those engines alongside the version refresh. Each affected option shows Checking... and updates independently to Signed in, Not signed in or State unknown.

[Current] Group configuration for Origin uses the same confirmation and result as other groups. A stopped Origin shows the next normal start notice after saving. Default settings show configured model and effort. A default model save uses the settings confirmation to count and name the running sessions on that engine that inherit the model. A model-only save with a known empty list skips the dialog. A confirmation lists immediate restarts only for affected model changes. The card shows unsuccessful or uncertain immediate restarts with their reason. The saved message mentions next-start effort and next-rotation thresholds only when those settings were saved. Pool displays contain only used and capacity values, without source or capacity-calculation explanations.

[Current] When a running group started with its saved model override reports a different model, group detail and the group configuration editor say “实际运行 {observed}，与已保存配置不一致” / “Actually running {observed}, which differs from the saved configuration” in the warning text color instead of a pending or applied state, and the save result uses the same sentence. When the live model catalog no longer offers a group's saved override, the editor shows “已保存的模型 {config} 不在当前可选列表中，请重新选择或跟随全局默认” / “The saved model {config} is not in the current list of available models. Choose another, or follow the global default.” in the warning text color above the model row and keeps the saved selection. When a group has no saved override and the catalog no longer offers the saved default of its runtime, the editor shows “这个 AI 引擎的默认模型 {config} 不在当前可选列表中，请到 AI 设置修改” / “This AI engine's default model {config} is not in the current list of available models. Change it in AI settings.” in the same place and color. A failed check uses the existing catalog message with Retry. These notes reuse `wb-note` and `wb-txt-warn` and wrap within the editor at 390 px.

[Current] Runtimes offering a custom default model show its role model and effort controls under the Default Model selector. These use the group editor's role rows, with two columns on desktop and stacked fields on mobile. Saved role selections are shown when reopening settings. While the account options load, the role area shows a status. If customization is unavailable or its options fail to load, show the corresponding message and allow choosing a standard model. A failed load offers Retry.

[Current] Runtime, connection, login, and delivery use distinct business copy; preserve the distinctions above.

[Approved] Chinese loading copy uses “…”; English keeps “...”. Errors state the outcome before the action. Copy changes only in PRs authorized to change copy, preserving interpolation and action conditions.

[Current] Automatic naming and deletion safety checks explain permission refusals without suggesting a retry. Naming retains its existing network/unknown-result and temporary-failure messages; raw error details remain folded in the technical view. These explanations share the scheduled-task permission mapping. Scheduled-task permission refusals show only the localized explanation, without appending the raw server message; other error details retain their existing formatting.

[Current] The AI engine card shows and upgrades the selected engine’s CLI. If an engine installed on demand cannot be found, the card shows its version as unknown and hides the upgrade action. The server command and Check sign-in button appear below the selector when that engine is selected as a candidate for default. The version row, upgrade action and confirmation use the registered runtime display names Claude, Codex and Antigravity. The Antigravity version row states that update checks are unsupported. A missing runtime name uses the localized unknown label in confirmation. Confirmed upgrade failures and deadlines retain their specific outcomes. Lost responses and unconfirmed upstream errors identify the runtime and show an unknown outcome.

[Current] The upgrade dialog lists the running sessions using the selected engine before the upgrade runs. Long lists scroll inside the confirmation while its actions stay visible. The card shows the upgrade result and any unsuccessful or unverified restart. With a known empty list, the confirmation uses the primary button and Core checks for affected sessions before upgrading. A nonempty or incomplete list uses the destructive button. After a confirmed upgrade, Core checks again before submitting restarts.

[Approved] The AI engine version row starts 12 px below the selector row when no notice intervenes. The upgrade action sits 8 px after the installed version and wraps to the next line when space is tight. Hide the action when the installed and latest versions are both known and no update is available. Show the target version in the action when an update is available. Use the plain upgrade label when either version is unavailable or checking is unsupported.

[Current] AI settings labels a missing version “版本未知” / “Version unknown”. If the runtime supports installation on demand, the note beside the regular “设为默认” / “Set as default” action explains that continuing installs the engine first if needed. An engine known to be signed out shows the sign-in guidance and its default action is disabled, including when the version is unknown. The existing affected-session confirmation describes the switch and its restarts. The operation line describes a switch in progress. After an interrupted reply, the result reports the observed default and version.

[Current] The time zone card uses one editable dropdown beside Save, at the same control height. Opening the dropdown shows regions and the countries covered by each time zone. Typing filters by time zone name, country code, or legacy city. Exact country-code matches appear first, with regional grouping in both sets of results. Arrow keys move through results, Enter selects, and Escape or leaving the field closes the list and restores the selected value. The list scrolls within the available viewport space. Hosts without a selection table use the same dropdown with the existing fallback names. An out-of-table saved time zone remains visible when it can be read, with a note explaining what happens on the next managed container restart.

## 8. Review Checklist and Browser Gates

[Approved] Read this document before every visual change, check the delivery against the design principles and sections 1–7, and update affected rules. Documentation-only changes do not introduce product mechanisms or site-wide tests. The new-standard checks in 8.1 and the assertions in 8.2 apply to the pages and controls a change migrates.

### 8.1 Self-Review of All Affected Visual Areas

- [ ] [Approved] Each changed area passes the four design principles. Colors follow their roles in section 1.1; orange appears only under the current page in the top navigation; a row carries at most one red signal.
- [ ] [Approved] On migrated pages, text uses only the sizes in section 1.3 (12, 14, 16, 24, 40 px and the phone 32 px) and the weights 400, 500 and 600. Spacing, radii and shadows follow section 1.4.
- [ ] [Approved] Text contrast is at least 4.5:1 in both themes, measured with any opacity applied (disabled controls excepted); every colored mark comes with text or a legend.
- [ ] [Approved] Record the page, row, controls, outer-frame heights, and centerlines for every actual row of mixed controls; outer-frame heights within each row are equal, centerline deviation ≤ 1 px, and segmented comparisons use the outer track rather than only the inner buttons.
- [ ] [Approved] Provide static screenshots for each changed page at 1280/390 px × light/dark, without hover or focus; cover the pages, tabs, menus, and drawers actually changed, and put images and measurement tables in the PR description.
- [ ] [Approved] Check actual hover, keyboard focus, selected, disabled, loading, and error states by family (section 3), and the loading, empty and error cases in section 5.3 that the change touches; mark families without the relevant capability as not applicable. Static styles alone do not prove interactions pass.
- [ ] [Approved] At 390 px, verify no unintended horizontal scrolling, text clipping, or obscured buttons; menus open and close, and keyboard focus is visible. Record visible dimensions and hit areas separately: every hit area is at least 44 × 44 px and adjacent ones do not overlap; inputs use 16 px text.
- [ ] [Approved] UI uses a single icon set without emoji icons; icon-only actions have names and are square (36 × 36 px on desktop); the interface has no development-plan numbers or internal jargon; delivery and execution states remain distinct.
- [ ] [Current] For charts, check text, gridlines, series, and tooltips in both themes; for existing animations, check that states remain readable with reduced motion.

### 8.2 Required Browser Assertions for Height Implementation

[Approved] In an isolated environment, use actual product code and a real browser to assert, at minimum, equal outer-frame heights and centerline deviation ≤ 1 px for these representative rows:

| Page | Same-row controls that must be compared |
|---|---|
| Overview | Time-range dropdown and Host status button at the right of the title row (on phones Host status sits in the page header); search field, running/asleep dropdown and Auto name button in the All groups filter row |
| Usage and costs | Range segmented outer track, start/end dates, Apply button |
| Scheduled tasks | Segmented outer track, dropdowns, search, or other controls in the filter row |
| Conversations | Top switch outer track and same-row actions |

[Approved] Also assert the approved sizes independently of the CSS tokens: desktop controls 36 px, small controls 32 px, icon-only buttons 36 × 36 px; phone inputs 44 px and phone hit areas at least 44 × 44 px. Check search inputs remain inside their outer frame. Record changed icon-only buttons with their identities and dimensions. Include configuration and rename states, and record the engine dropdown row, activity visible/hit geometry, composer, multiline, and content/navigation exceptions explicitly. Equal peer heights alone do not establish the correct size.

[Approved] The same assertions must fail against the old CSS. Review mutation tests provide the negative control; do not rewrite product source at runtime to introduce errors. Tests call actual product entry points rather than re-evaluating source code.

[Approved] When changing mobile or responsive layouts, run the affected gated browser tests (`ZYLOS_CHAT_INTEGRATION=1`), covering at least 390 px. If they cannot run, state the specific reason and remaining checks; static checks cannot substitute for a passing result.

[Approved] JS and CSS use stable URLs with `Cache-Control: no-cache` and ETag validation; HTML remains `no-store`. Delivery records actual test files, commands, pass/fail counts, and exit codes. Keep inventory tables, retest tables, screenshots, and test logs in the PR; do not commit evidence artifacts to the repository.

[Approved] Run only checks relevant to this revision's scope and proven to be isolated. Organize tests according to the repository AGENTS.md rules for locations, naming, and lifecycle; do not touch live resources. For documentation-only revisions, state that there are no product or responsive changes, and check links, rule statuses, and the complete PR diff.

### Component sandbox permissions

The profile drawer shows last use in the instance time zone, two additive presets and a warning about local process impersonation on the host. All read-only excludes conversation content, memory files and terminal history. Both presets exclude memory and schedule writes. These highly sensitive rows require separate confirmation with the consequences spelled out. A preset collects its new sensitive grants into one confirmation. Cancelling leaves the draft unchanged.

Checkboxes toggle individual grants. A segmented control selects the component's own channel or all channels for group reads, group control and schedule reads. A broader scope requires confirmation. The capability and exclusion descriptions follow the selected scope. Preset buttons and segment tracks are currently 30 px high on desktop and 36 px on phones. The drawer keeps its scroll position as the selection changes.

The denied-request list shows the component, a localized outcome and reason, and the fixed-boundary status when applicable. The action, target, diagnostic code, first and last occurrence in the instance time zone, and occurrence count are available in a collapsed Details disclosure. The grant dialog lists the component, action, target scope, and when the grant takes effect, followed by permission details and any sensitive-grant acknowledgment.

For a hosted session notice, the denial row shows why review is unavailable when it cannot resolve a current host. The grant dialog shows the exact source group and checks its current host when opened. The dialog explains that subsequent notices follow the source group's active host. The component profile displays hosted notice grants using removable tags and applies removals through the existing Save flow.

The Denied requests view also shows a read-only Network errors section. Its summary identifies DNS resolution failures and explains that no sandbox grant is needed. Each row shows the component, domain, recorded resolver error code, occurrence count, and first and last occurrence in the instance time zone. The list fits its content when short. The section has its own refresh control and can load more results when another page is available. While the section is visible, including its empty state, the denied-request list scrolls within its section on desktop and is capped at 45% of the viewport height on mobile.

Own-channel message sending is shown as status text, and control notifications have a single checkbox. A grant that is always effective on the host has a checked, disabled row with a passive 「宿主机上默认生效」 tag, even when the profile lists it. Live instance updates follow the instance-read grant and live aggregate counts follow the counts grant.

The grant dialog for own-channel control notices describes the allowed recipients and the restrictions on keystrokes and cross-channel delivery. The automatic-upgrade dialog uses the profile's existing risk copy and the sensitive-grant acknowledgment checkbox. Confirm is disabled until the owner checks it.

Public web route validation and alignment messages appear beside the route list. The drawer uses the existing saved and pending restart states when a public web grant changes.

Putting a Host component in the sandbox opens a switch dialog. It lists the default grants, then each permission the switch would add as a checkbox, all checked. When Core reports scheduled tasks, two lists follow: the tasks the component declares, each with its schedule, optional time limit and command, which keep running inside the sandbox; and the owner's tasks that run the component's code directly on the host, each with its name and command, which the switch pauses. A listed task that is not currently scheduled carries a 「未在排程，保持不变」 tag. Then comes a note that the sandbox uses its own home directory and the component may need to sign in again. When Core reports an upstream proxy problem, its warning is the last item above Confirm, in a bordered warning block that uses the same tokens as the page's warning rows rather than the dialog's paragraph style. Each sensitive Dashboard API row carries the 「敏感」 tag. Its acknowledgment checkbox appears while the row is checked, and Confirm stays disabled until every shown acknowledgment is checked. While the request is pending the checkboxes and Confirm are disabled; a refused request shows its reason in the dialog and unlocks it. An accepted request closes the dialog, and the drawer follows the switch, which runs on the machine. When the component cannot be switched, the drawer disables 「在沙箱中运行」 and shows the reason in plain words below the actions; on a machine whose Dashboard predates the switch, the reason is to upgrade Zylos first.

While a switch runs, whether it was started from this page, another browser or the agent's command line, the drawer shows its current step (preparing, installing dependencies, switching, or recovering after an interruption) as a status line, the assign button reads 「切换中…」 and is disabled, the restart and remove actions are disabled, and Save is disabled with a hint. Undo and Save stay together at the right end of the save row; when the hint is too long for one line, both buttons wrap to the next line as a group. The drawer refreshes the component every few seconds until the switch ends. A failed or interrupted switch stays as a red status line with its finish time and, when Core recorded one, the reason in plain words (an unrecognized error code is shown as is; Core's catch-all code adds nothing), until the next switch; the line says whether the component is still on the host or needs attention because returning to the host also failed. A successful switch, with the reminder that the component may need to sign in again, shows only in a drawer that watched it finish.

### API keys in Settings

Component attribution appears below the key name and wraps within the name
column, including long component names. The scope badge stays in its own column and displays “No permissions” when a custom key has no recognized permissions.

### Engine credentials in Settings

The AI settings show one card, 「<engine> 的凭证」 with the key icon, under the
engine card; it follows the engine chosen there. It uses the settings card, the
API-key table, button and input families: the name with a 「默认」 badge and,
in muted details under it, the type, address (host name only) and the key's
last four characters after ••••; then state, quota (five-hour and seven-day use
as percentages, or unknown), the number of session groups using it, and actions. The name
cell takes the width the other cells leave, but never less than 10em: a long name ends in an ellipsis and
the details wrap. State and use may wrap, each keeping 9em so they take at most two lines and a column never shrinks to one
character per line. Quota shows each pool on a separate line when the engine reports pools. Desktop quota lines do not wrap.
A rate-limit end time shows the date when it falls outside today in the instance time zone.
Actions stay on one line, and a table wider than the
card scrolls sideways with the fade hint. On phones each credential stacks: name and details, then state and use on
one line, then quota on its own line, labelled because the header is hidden, then the actions. The local login has no Replace or Delete and a note says it is
managed with zylos auth. The first load shows placeholder bars of the table's
height; a failed first load says the list could not be loaded, with Retry, and a failed refresh
keeps the list with one line above it and Retry (section 5.3). Add credential
sits in the card header and, like every action, shows only where the page may
write. Add and Replace share one dialog: the key field is a password field that
is never saved by the page and is emptied when the dialog closes; Replace shows
the name, type and address as plain text with the note that the address cannot
be changed, and takes only the new key. A change that restarts session groups
asks first and names them, with the red button; groups whose state could not be
read are named as ones that may restart, and when the running sessions could not
all be read the question says some groups may restart. Delete asks with the red button.
A change's result, including which groups restarted, shows in the card.
Where the engine offers subscription sign-in, the Add type list puts it first
and selects it by default. It hides the address and key fields, keeps only the
name, and the primary button reads 开始登录. The built-in login row also shows
the detected credential type when it is available. A login credential's row has 重新登录 (sign in
again) instead of Replace; it asks first with the restart list, like Replace.
Starting turns the dialog into the sign-in panel in the same box: a status line
while the link is prepared, then numbered steps with the link (opens in a new
tab, wraps anywhere), the device code in the monospace title size with Copy, or
the authorization-code password field with a note that the code works once, and a
countdown in muted text. When the start brings advice for entering the device
code, it shows above the steps. After the code is sent or the engine reports back, the
panel shows only 正在验证登录…. A countdown that reaches zero reads 正在确认状态…,
not expired; a failed poll shows 连接中断，正在重试 in warning text. A failure
shows its text in warning colour with 重新开始: a fixed text for each error,
and when the sign-in did not complete after advice was shown, that advice follows
the failure text; a taken name brings the
name form back with the error under it. Cancel, Escape and a click outside
cancel the sign-in. Verify both languages and themes at 1280 px and 390 px,
including the dialog and the sign-in panel.

### Session hosting in Settings

Session hosting uses the existing settings card, button and input families, in
two cards under This machine. The allowlist shows each channel as a tag with ×;
× removes it at once without a question, since adding it back is one step. New
channels are picked from a searchable list under the field below the tags: it
opens on click or focus, typing filters it, and it offers only the channels this
machine has registered that are not on the allowlist yet, so typed text that names
none of them adds nothing. If the registered channels cannot be read, a note
takes the field's place and only adding is unavailable: the tags and the
relationship list still show and work. The relationship list is
one of the settings long lists (see section 6) and shows group names, the initiating
group, and creation time; 「解除」 asks first in a dialog titled 「解除会话托管」 with the
red button, and cancelling sends nothing. A change's result shows in the card
that made it. Long names wrap and actions move below the text on narrow screens.
Verify both languages and themes at 1280 px and 390 px, including action labels,
focus, and the allowlist field with its list open.

### Dashboard startup

On phones, keep the page hidden until the mobile navigation is ready. If
startup stops, reveal the page and show a full-width error alert at the top of
the content. The alert names the step that stopped and includes a Reload
button that reloads the page when activated. Both use the Dashboard language
even before translation packs load. The button uses the regular desktop
and mobile control heights.

### Terminal history

The session selector keeps the server's most-recently-updated order. The
adjacent Load more sessions button appends the next page without changing the
selected session. Its frame aligns with the select on desktop; at narrow
widths it wraps below the select. The timeline starts at its newest page and
prepends earlier entries without moving the reader's scroll position.

### System notification language

This machine shows a system notification language card immediately after the
timezone card. The select and Save button use the standard control heights. An
unset language shows the original-wording hint inside the closed select, and
the hint wraps if needed. The open list contains only supported languages in
their native names. The card explains its scope and shows read-only, save, and
error feedback beside the controls.

### Host resources

The machine card shows current swap usage as used and total GiB in both detail
levels. The plain view uses a key-value row. The technical view uses the
same paragraph styling and spacing as the PM2 summary above the chart legend.
An unavailable sample appears as an em dash.
