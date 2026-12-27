# Dashboard Visual Design Specification

Scope: Dashboard pages, detail drawers, rich conversation content, light and dark themes, and desktop and mobile interfaces.

Runtime model selectors use the existing labeled controls and action row. For a model with no independent effort, omit the effort control. A catalog loading or failure state preserves the saved selection and uses an inline status with a localized Retry button on failure. Custom session models use the existing model row and one model-and-effort row per role. Each role offers a runtime default that hides its effort control. The rows stack using the existing mobile layout. The account check displays inline loading, unsupported-account, and retry states.

In AI engine settings, show a warning below the model controls when the live catalog excludes the saved default. Name the saved model and its effort when applicable, or use the editor label for a custom model. A failed live check displays an inline catalog error and a localized Retry button. The check leaves the saved selection available while it runs.

[Approved] In AI engine settings, the threshold follows the model when effort is hidden. At widths of 760 px and below, it sits below the model and aligns with its left edge. When a custom model shares its rotation threshold with a preset, a localized note below the input names that preset. The threshold confirmation uses the preset's display name. Undo and Save stay at the right edge. Save feedback starts on a separate full-width line below the buttons and is left-aligned at all widths. Howard approved this scope in OpenMax card `1790221316398` on 2026-12-15.

[Current] On desktop, when model effort is hidden, the model and threshold grid uses the same column widths and gap as the custom role rows. The model aligns with the planner model and the threshold starts at the planner effort column.

[Approved] Howard has approved the following 22 design decisions as the basis for subsequent implementation and review. This revision updates the specification only; it does not mean the product migration is complete. Subsequent height changes adjust only height and alignment, preserving the approved segmented-control colors and existing interactions.

[Current] Styles are based on `8c08d822`. The sections below record maintainable tokens and control families. The complete value snapshot in the PR #1254 description is baseline evidence and is not copied into this specification for every visual change.

[Approved] Rule status meanings: **[Current]** describes the interface at the value baseline; **[Approved]** identifies implementation and review requirements. Decision-number references follow the decision list. Historical values do not represent approved targets. All relative source links start from this file's directory; variable names help developers locate code, while the interface uses plain language.

## Decision List

Claude rotation settings label the threshold as a percentage of the model window. Settings show any compaction warning or missing-estimate explanation in the save result. Group details show a running session's warning next to its configuration.

[Approved] All 22 items follow Howard's reply in TG topic 16 msg 659. The scope of decision 4 also follows option B in msg 677 and the composer exception confirmed in msg 736. The table records approved requirements and migration effects. The originally proposed mobile sizes in decisions 3,4 have been changed to 36 px per the reply, and decision 13 again includes negative margins that extend mobile touch targets.

| Decision | Subject | Historical values and page examples | Approved requirement | Effects and tradeoffs | Status / evidence |
|---|---|---|---|---|---|
| 1 | Regular desktop toolbar height | Usage switches and dates 32 px, Apply 30 px; settings inputs and buttons 32 px | Standardize on 30 px; measure segmented controls as the entire outer track at 30 px | Usage, settings, scheduled-task filters, and chat headers become more compact; existing 32/34 px values in regular toolbars require migration; large forms follow approved decision 3 | Approved (TG topic 16 msg 659) |
| 2 | Compact desktop toolbar height | Overview search 26 px, short segmented outer track 22 px; small buttons and filter chips 26 px | Standardize on 26 px, including desktop Overview | Overview segmented controls grow by 4 px; small icon actions match their toolbar, without enlarging every small graphic | Approved (TG topic 16 msg 659) |
| 3 | Large form height | Scheduled-task fields 34 px; conversation question fields and submit buttons 36 px on desktop, 40 px on mobile | Large fields and same-row buttons are 36 px on both desktop and mobile | Scheduled-task forms become taller; mobile question fields and submit buttons shrink from 40 px to 36 px, while textareas continue growing with content | Approved (TG topic 16 msg 659) |
| 4 | Minimum ordinary mobile interaction target | Most workbench controls have a 40 px minimum, settings navigation and top-bar icons 44 px; Overview search outer frame remains 26 px | Ordinary single-line interaction frames have a 36 px minimum; standardize ordinary mobile single-line controls on 36 px; navigation elements such as settings navigation and top-bar icons remain 44 px | Ordinary mobile single-line controls (including search, filters, and buttons) become 36 px; mobile composer input, attachment, and send buttons retain current sizes as an exception (msg 736); navigation retains its own dimensions and multiline options are not compressed | Approved (TG topic 16 msg 659; msg 677 option B; msg 736 composer exception) |
| 5 | Passive status pill height | Runtime pill minimum 24 px, connection pill 28 px, question status 24 px | Standardize passive pills on 24 px | Top-bar connection status becomes slightly more compact; clickable pills still follow their row and mobile touch-target tier | Approved (TG topic 16 msg 659) |
| 6 | Control corner radius | Buttons and fields commonly 8 px; pricing inputs 6 px, conversation lists 9 px, local controls 7/10/11 px | Standardize single-line buttons, fields, and selectable list rows on 8 px | Settings, conversation lists, and local inputs gain consistent outlines; graphics and badges do not use this tier | Approved (TG topic 16 msg 659) |
| 7 | Bottom-sheet top corners | Mobile More menu 16 px, local conversation sheets 14 px | Standardize bottom-sheet top corners on 16 px | Local conversation sheets become slightly rounder; other overlays retain their own family rules | Approved (TG topic 16 msg 659) |
| 8 | Fully rounded component radius | Chip 13 px, pill 20 px, connection pill 999 px, dots 50% | Standardize capsules on 999 px; circles remain 50% | Remain fully rounded after height changes; avoid fixed 13/20 px radii becoming mismatched with height | Approved (TG topic 16 msg 659) |
| 9 | Message composer container radius | Desktop composer 11 px; mobile input 22 px, send button fully rounded | Change desktop container to 12 px; mobile input remains 22 px | Slightly refine the desktop outline, preserving the mobile input's capsule appearance | Approved (TG topic 16 msg 659) |
| 10 | Ordinary surface shadows | Base-card blur 42 px in light theme, 26 px in dark; rich-content cards use short shadows and fine outlines, with separate button shadows | Give cards the same short shadow and fine outline as rich conversation content; buttons and selected blocks retain their own light shadows | Memory and base cards become lighter; buttons and selected blocks remain distinct rather than sharing one shadow | Approved (TG topic 16 msg 659) |
| 11 | Overlay shadows | Drawers inherit the theme's large shadow; local popups hard-code blur values such as 16/32 px | Drawers and popups share the same soft large shadow, retaining the current effect for each light and dark theme | Local popup shadows change; focus rings and selection side lines are not overlay shadows | Approved (TG topic 16 msg 659) |
| 12 | Main spacing tiers | Root spacing 4/8/16/24/32 px; rich-content card padding 20 px desktop, 16 px mobile; form row spacing 14 px | Use main tiers 4/8/12/16/20/24/32 px | Move general spacing such as 14/18/22/28 px in forms to the nearest suitable tier; do not mechanically round safe-area or chart values | Approved (TG topic 16 msg 659) |
| 13 | Micro spacing and compensation | Segmented padding 2 px, icon/text gaps commonly 3/5/6/7 px; negative margins extend mobile touch targets and center graphics | Consolidate icon/text gaps into 2 px and 6 px tiers; retain 1 px adjustments for graphic alignment; retain negative margins that enlarge mobile hit areas | Small actions become more consistent; retain precise values such as 1 px for decorative graphics, negative mobile touch-extension margins, and safe-area formulas | Approved (TG topic 16 msg 659) |
| 14 | Font-size tiers | Headings 15/17/19/20 px; body 13/14 px; descriptions 11.5/12 px; tiny badges 9–10.5 px | Headings 16/18/20 px, body 13/14 px, controls 12/12.5 px, descriptions 11/12 px; mobile inputs retain 16 px | Consolidate heading and description sizes; chart ticks and tiny badges retain their dedicated sizes without enlargement | Approved (TG topic 16 msg 659) |
| 15 | Line-height tiers | Root is 1.5 times font size; conversation body 24 px, field descriptions 18 px, labels 20 px; local values range 1–1.8 times | Retain root 1.5; body 14/24 px, descriptions 12/18 px, labels 13/20 px; vertically center single-line controls | Consolidate multiline content into the three combinations; graphics, chart ticks, and dedicated badges retain their own line heights | Approved (TG topic 16 msg 659) |
| 16 | Panel-layer colors | Base cards use translucent white; workbench panels are solid; conversations have sunken and raised selected surfaces | Ordinary panels adopt the same hierarchy as rich conversation content: flat panels, sunken inputs, raised selected blocks | Unify ordinary panel layers; retain transparent navigation backgrounds, code backgrounds, and dedicated internal-forwarded-message colors | Approved (TG topic 16 msg 659) |
| 17 | Secondary description text color | Base descriptions commonly use gray `--text-muted`; rich-form descriptions use darker `--c-ink-meta` | Make body descriptions one gray tier darker for readability in light theme; decorative ticks retain their colors | Improve light-theme descriptions without simultaneously recoloring body or emphasized text | Approved (TG topic 16 msg 659) |
| 18 | Primary and destructive action colors | Workbench and questions already share primary, danger, and hover/pressed colors; old local rules still contain fixed colors | Standardize primary actions on deep teal in light theme and bright teal in dark theme, destructive actions on red; retain corresponding hover and pressed brightness changes | Remove duplicate local values while preserving existing light-theme deep teal, dark-theme bright teal, and danger red | Approved (TG topic 16 msg 659) |
| 19 | Disabled appearance | Ordinary button opacity 0.5, icons 0.38, question buttons 0.45, options 0.55; fields include an opaque dashed exception | Standardize buttons and options on 0.5; input text remains opaque, with sunken backgrounds and muted text | Disabled icons become clearer; preserve readable field values, and do not express every disabled state solely through reduced opacity | Approved (TG topic 16 msg 659) |
| 20 | External button focus | Workbench uses a 2 px outline with 2 px offset; question buttons use a double ring | External buttons use two focus rings: the inner ring separates button and outer ring, and the outer ring uses the accent color | Bring keyboard focus treatments closer across both button families; dark and destructive buttons retain semantic colors | Approved (TG topic 16 msg 659) |
| 21 | Input focus | Workbench uses a 2 px outline; rich forms and mobile composer use a 3 px ring | Focused inputs use a 3 px outer ring, normally accent-colored and red on error | Change search, date, and ordinary input focus; retain danger-colored rings for invalid fields | Approved (TG topic 16 msg 659) |
| 22 | Loading-copy punctuation | Both “…” and “...” ellipses exist; error descriptions vary in length | Standardize Chinese loading text on “…”; retain “...” in English; errors state the outcome before the action | Migrate only in PRs authorized to change copy, preserving interpolation and action conditions | Approved (TG topic 16 msg 659) |

## 1. Design Tokens: Consistent Appearance for Shared Purposes

[Current] Page backgrounds, panels, sunken surfaces, and selected surfaces serve different layers. Light theme primarily distinguishes layers through pale backgrounds and borders; dark theme uses surface brightness. Simply replacing light-theme white backgrounds with black is insufficient.

[Approved → decisions 16,17,18] Migrate surfaces, description text, and action colors according to decisions 16,17,18. Runtime states and chart series retain their respective business mappings; other current theme values remain unchanged. Consult the value snapshot and source for complete local colors and formulas; identical color declarations do not necessarily serve the same purpose.

### 1.1 Theme Table

[Current] Each row below represents a purpose; the two value columns show current light and dark theme values, not new colors introduced by this revision.

| Purpose / variable | Light | Dark |
|---|---|---|
| Page `--bg` | `#f7faf9` | `#11171d` |
| Secondary layer `--bg-secondary` | `rgba(255,255,255,.76)` | `#19222b` |
| Base card `--bg-card` | `rgba(255,255,255,.88)` | `#19222b` |
| Elevated panel `--bg-elevated` | `#ffffff` | `#202c37` |
| Code background `--bg-code` | `rgba(241,245,249,.9)` | `#15202b` |
| Body text `--text` | `#101827` | `#e6edf3` |
| Secondary text `--text-dim` | `#526170` | `#b1bfcc` |
| Muted text `--text-muted` | `#64717d` | `#93a4b5` |
| Accent `--accent` | `#0d9488` | `#43c7b5` |
| Accent hover `--accent-hover` | `#0f766e` | `#6cddcd` |
| Pale accent background `--accent-dim` | `#ccfbf1` | `#173e3b` |
| Purple / green `--purple/green` | `#6366f1` / `#059669` | `#b0a5ff` / `#50c996` |
| Border `--border` | `rgba(15,118,110,.16)` | `#334656` |
| Focus `--border-focus` | `rgba(14,165,163,.45)` | `#43c7b5` |
| Navigation background `--nav-bg` | `rgba(255,255,255,.82)` | `#19222b` |
| Sleeping (not running) / idle | `#64748b` / `#16a34a` | `#8b99a8` / `#50c996` |
| Busy / waiting | `#a16207` / `#2563eb` | `#e9ba62` / `#70a9ff` |
| Possibly stuck / stuck / unknown | `#ea580c` / `#dc2626` / `#6b7280` | `#f8a369` / `#f77c87` / `#9ba7b4` |

[Current] Workbench runtime colors are separately working `#1b9d75`, idle `#82b9ac`, waiting `#d69b35`, and error `#db5252`. Usage chart series use `#0d9488/#6366f1/#d97706`; conversation chart series use `#35a998/#e1a33d/#4f8cf7/#e06b83/#aa79e8/#73859f`. Quota bars change color continuously with the remaining proportion and must not become fixed success/failure colors.

Host details use the existing account quota grid for named pools, with separate five-hour and seven-day readings and reset times. Each row wraps on narrow screens. Overview uses the primary weekly reading.

[Current] Light-theme `--text-muted` is `#64717d` (4.8:1 on the page, 5.0:1 on cards; formerly `#7a8794`, 3.5:1) so captions, headers, timestamps and hints meet 4.5:1 on page and card surfaces (tinted selected and hover rows stay near 4.3:1). Chart ticks follow it in light theme. Browser-drawn surfaces (text selection, native checks and radios) use the theme accent; headings balance their line breaks and paragraphs avoid a lone last word. Group subtitles on Overview, task descriptions in the Schedule list and the conversation activity notes (more, thinking, handled) use the description tier `--c-ink-meta` (decision 17). (Howard, TG topic 5950 msg 9721)

### 1.2 Token and Formula Maintenance References

[Current] When modifying a family, update only the table below and the approved decisions. Linked sources govern exact color mixing, theme overrides, and dedicated values, avoiding duplicate documentation of every CSS declaration.

| Purpose | Current token / core value | Exact source |
|---|---|---|
| Panels, subtle borders, hover backgrounds | `--wb-panel/line/line-strong/hover` | [wb.css lines 4–11](../public/css/wb.css) |
| Sunken, selected, and input surfaces | `--c-surface/sunken/raised/input-bg` | [wb.css lines 44–57,111–119](../public/css/wb.css) |
| Primary/destructive actions, soft status backgrounds, description text | `--c-primary/danger/on-fill/ink-meta` and related tokens | [wb.css lines 59–80,104–129](../public/css/wb.css) |
| Status-card outlines (error, waiting, working) | `--c-danger-outline/warn-outline/success-outline` (state color at 40/45/40%, both themes) | [wb.css lines 81–84](../public/css/wb.css) |
| Card, button, filled-button, selected-block shadows | `--c-shadow-card/btn/fill/thumb/xs` | [wb.css lines 86–94,130–138](../public/css/wb.css) |
| Base and overlay shadows | `--shadow-card`, `--shadow-card-hover`; light blur 42/52 px, dark 26/32 px | [Light theme](../public/themes/light.css), [dark theme](../public/themes/dark.css) |
| Main radii and spacing | Radii 12/8/4 px; spacing 4/8/16/24/32 px | [style.css lines 10–18](../public/css/style.css) |
| Rich-content radii and padding | Radii 6/8/12 px; padding 20 px desktop, 16 px mobile | [wb.css lines 35–42](../public/css/wb.css), [conversation.css line 1448](../public/css/conversation.css) |
| Charts and quota bars | Series, axes, tooltips, and continuous-color formulas | [Usage](../public/js/wb/usage.js), [conversation charts](../public/js/wb/conversation-charts.js), [quota](../public/js/wb/instance-strip.js) |

[Approved → decisions 6,7,8,9,10,11,12,13] Migrate affected control, bottom-sheet, capsule, and input-container radii, shadows, and spacing according to the approved decisions. Retain 1 px graphic-alignment adjustments and negative margins enlarging mobile hit areas. Card radius 12 px and segmented inner blocks at track radius minus 2 px are current values and remain. Selection side lines and focus rings retain their semantics and must not be bulk-replaced as ordinary shadows.

### 1.3 Fonts and Typography

[Current] Body text uses the local Inter variable font, with Chinese falling back through system Chinese fonts. Monospaced content uses JetBrains Mono, falling back to system monospace when absent. [Font declarations](../public/css/style.css) and [font references](../public/index.html) are the maintenance entry points.

[Approved → decision 14] Size tiers live in the shared `:root` in [style.css](../public/css/style.css).

| Tier | Variable | Use |
|---|---|---|
| 9 px | `--fs-micro` | Smallest chart marks and badges |
| 10 px | `--fs-tiny` | Tick labels and compact badges such as draft and fleet link badges |
| 10.5 px | `--fs-badge` | Chart annotations and dedicated context, mode, and price badges |
| 11 px | `--fs-caption` | Compact descriptions and metadata |
| 12 px | `--fs-small` | Regular descriptions and compact controls |
| 12.5 px | `--fs-control` | Compact controls such as filters, toolbar actions, and menu options |
| 13 px | `--fs-body-sm` | Compact body text and field labels |
| 14 px | `--fs-body` | Body text |
| 16 px | `--fs-title-sm` | Small headings |
| 18 px | `--fs-title-md` | Intermediate headings |
| 20 px | `--fs-title-lg` | Page headings |
| 16 px | `--fs-input-mobile` | Text fields and selects at 760 px and below |
| 14 / 16 px | `--c-input-fs` | Rich conversation question fields use the body tier on desktop and the mobile input tier at 760 px and below. |

[Approved] Weight uses three tiers (Howard, TG topic 5950 msg 9680). The variable font still declares its supported weight range of 100–900.

| Tier | Variable | Use |
|---|---|---|
| 400 | `--fw-body` | Regular text |
| 500 | `--fw-control` | Controls, configuration labels and unselected segments |
| 600 | `--fw-strong` | Titles, emphasized text and selected segments |

[Approved → decision 15] Multiline text uses the applicable size and line-height pair. Other text inherits the root ratio. Vertically center single-line controls in their existing frames.

| Tier | Variable | Use |
|---|---|---|
| 1.5 | `--lh-root` | Root and other multiline text |
| 14 / 24 px | `--lh-body` | Multiline body and conversation text |
| 12 / 18 px | `--lh-caption` | Descriptions and help text |
| 13 / 20 px | `--lh-label` | Multiline labels and compact body text |
| 1.2 | `--lh-control` | Single-line buttons, segmented controls, tabs and chips in their existing vertically centered frames |
| 1.3 | `--lh-chart-label` | Chart labels |
| 22 px | `--lh-diagram` | Diagram connector glyphs |
| 1 | `--lh-close-glyph` | Modal close glyph |
| 1 | `--lh-activity-pill` | Compact phone conversation activity pills |
| 1.2 | `--lh-pill` | Small fleet and memory badges |
| 16 px | `--lh-badge` | Question status and mode badges |
| 18 px | `--lh-badge-bordered` | Bordered badges and fixed annotation counters |
| 15 px | `--lh-badge-price` | Price badges |
| 22 px | `--lh-composer-mobile` | Decision 4 exception for the mobile message input. The line box preserves the 44 px frame with the existing padding and borders. |

[Approved] CSS declarations and inline styles in HTML and JS use these variables for font size, weight and line height. Retain inherited sizes, the existing relative `0.92em` size and zero for hidden labels. Numeric values belong in shared token definitions. The font face's supported weight range is a font descriptor.

[Current] See the complete value snapshot for long-tail radii, shadows, borders, spacing, and icon overrides. Geometry, column widths, safe areas, and chart-specific values are outside bulk font-size or spacing-tier migrations.

## 2. Control Dimensions and Same-Row Alignment

[Approved] Buttons, inputs, search, dropdowns, dates, and segmented controls on the same row use the same height tier and are vertically centered. Compare the segmented control's **outer track** with other controls' outer frames; the inner selected block is inset by the padding. Heights within each row must be equal, with vertical centerline deviation no greater than 1 px.

[Current] Desktop Overview search is 26 px high and the segmented outer track is 22 px, both centered at 146.5 px: sharing a centerline does not make their heights equal. The Usage row has 32 px range and date controls and a 30 px Apply button; the chat sidebar has a 34 px track and 28 px Refresh button. Check heights and centerlines separately in these cases too.

[Current] The historical columns below record the final effective dimensions in the baseline version. Later styles may override earlier declarations; one variable does not prove site-wide consistency. The convergence column contains approved targets; historical values are not exceptions.

| Family | Historical desktop values | Historical mobile values | Convergence requirements |
|---|---|---|---|
| Ordinary, primary, destructive buttons | Regular 30 px, small 26 px, settings 32 px | Many workbench controls have a 40 px minimum | [Approved → decisions 1,2,4] Desktop regular 30 px, compact 26 px; standardize ordinary mobile single-line interaction frames on 36 px |
| Inputs, search, dropdowns, dates | Inputs 28 px; Overview search 26 px; dropdowns and dates commonly 32 px | Some have a 40 px minimum; Overview search outer frame remains 26 px | [Approved → decisions 1,2,4] Desktop regular 30 px, compact 26 px; standardize ordinary mobile single-line interaction frames on 36 px |
| Segmented controls | Regular track 32 px, compact track 22 px, chat-list track 34 px | Tracks commonly 44 px | [Approved → decisions 1,2,4] Desktop regular 30 px, compact 26 px; standardize ordinary mobile single-line interaction frames on 36 px |
| Large fields, question submit buttons | Scheduled-task fields 34 px; question family `--c-h` is 36 px | **Question family `--c-h` is 40 px**; field font size 16 px | [Approved → decision 3] Large fields and same-row buttons are 36 px on desktop and mobile; mobile question fields and submit buttons shrink from 40 px to 36 px |
| Multiline inputs | Task description minimum 120 px; question textarea minimum 88 px | Grow with content and dedicated rules | [Current] Single-line heights do not apply |
| Message composer and send | **Final effective height 40 px**, overriding the earlier 30 px | **Final effective height 44 px**; attachment width 40 px, send 44 × 44 px | [Current] Separate from the question `--c-h` family; decision 04 exception (msg 736): mobile message input, attachment button, and send button retain current sizes |
| Icon buttons, links | Icons 30 × 30 px, small 24 × 24 px, top bar 32 × 32 px; Refresh 26 × 28 px; links follow content | Existing mobile targets 40/44 px | [Approved → decisions 1,2,4; TG topic 15 addendum] Resized desktop icon buttons are square: compact 26 × 26 px, regular and top bar 30 × 30 px; ordinary mobile single-line interaction frames 36 px, top-bar navigation icons remain 44 px |
| Chip, tag, pill | Chip 26 px; tag outer frame 20 px (retained); pill minimum 24 px, connection pill 28 px | Interactive chips follow mobile touch-target tiers; passive status is not treated as a button | [Approved → decisions 2,4,5] Desktop workbench toolbar chips 26 px, ordinary mobile single-line interaction frames 36 px; question option chips retain 32 px on desktop and 36 px on mobile, outside the compact toolbar tier; passive pills 24 px, tags retain current sizes |
| Switches, check controls | Switches 36 × 20 px, micro switches 22 × 12 px, check controls 16 × 16 px | More-menu switches 40 × 24 px; question options minimum 48 px | [Current] |
| Navigation, multiline lists | Top bar 48 px, tabs 30 px, settings navigation 34 px, conversation list minimum 58 px | Top bar 52 px, bottom navigation 56 px, settings navigation minimum 44 px, menu items minimum 52 px | [Approved → decision 4] Mobile navigation elements such as settings navigation and top-bar icons remain 44 px; multiline options are not compressed; adjust other navigation only for same-row misalignment |

[Current] Dimension references: [workbench controls and search](../public/css/wb.css) lines 141–179,303; [question fields](../public/css/conversation.css) lines 1288–1310,1448; [final composer overrides](../public/css/conversation.css) lines 824,1704–1709.

[Approved; source: Howard, TG topic 15, “follow your suggestion”] Icon-only buttons whose height changes with a row tier remain square: compact desktop 26 × 26 px, regular desktop and top bar 30 × 30 px, ordinary mobile 36 × 36 px, and mobile navigation 44 × 44 px. Width follows height, including small icons, group actions, toolbar icons and conversation header actions. Dedicated controls whose height is unchanged, such as the composer attachment button (40 × 44 px on mobile), retain their approved geometry.

[Approved; source: Howard, TG topic 15, “follow your suggestion”] Question option chips remain 32 px on desktop; the 26 px compact tier applies to toolbar controls, not question options. Mobile question chips retain the approved 36 px tier.

[Approved] When top navigation and detail tabs already occupy separate rows, adjust them only if they are misaligned with other controls on their row. After wrapping, check each actual row separately; do not offset individual controls to compensate for a particular language.

[Approved] The AI engine dropdown and Set as default button share the regular desktop height. At phone widths the dropdown fills its row, and the button or Default badge moves below. The dropdown and button use the regular mobile touch height. In the mobile conversation header, busy/idle activity pills retain their existing visible dimensions (22 px high); a transparent extension provides a centered 44 px-high click target matching navigation controls. Measure visible geometry and hit geometry separately for this exception; do not enlarge the visible pill to 44 px.

## 3. Control Families and Interaction States

[Current] Ordinary, primary, and destructive buttons each have default, hover, and pressed appearances. Selected, keyboard focus, disabled, and loading are distinct states; do not describe unimplemented states as existing component capabilities.

| Family | Current default, hover, pressed, and selected states | Current focus, disabled, and loading states |
|---|---|---|
| Secondary / icon / link buttons | Ordinary buttons have panel backgrounds and borders; hover uses a pale background, darkens icons, and underlines links | Shared outline focus. Disabled opacities are 0.5 and 0.38 respectively, and links become muted. Settings actions use the loading treatment below. |
| Primary / destructive buttons | Use their respective semantic colors, with corresponding darker/brighter hover and pressed colors | Workbench and questions have two focus treatments; question disabled opacity 0.45; existing submission flows disable controls while submitting |
| Inputs / dropdowns / dates / search | Panel backgrounds in light theme, recessed rich-form backgrounds in dark; rich-form borders darken on hover and use danger color on error | Workbench outlines and rich-form rings coexist; disabled fields retain readable values; loading hints are usually adjacent |
| Menu rows (phone More menu) | Transparent rows with a dimmed icon; hover uses a pale background; switch rows show on/off with the switch | 2 px inner focus; disabled rows 0.5 opacity with a default cursor and no hover background; no loading state |
| Segmented controls | Recessed track, transparent unselected options; pale hover background; raised selected option with a light shadow and heavier text | 2 px inner focus and disabled opacity 0.5. The Settings session-mode segment uses the loading treatment below. |
| Chip / question options | Selected filter chips use a pale accent background; question options have hover, pressed, and selected borders and backgrounds | Question focus follows native check controls; disabled options 0.55, check controls 0.5; loading is handled by the owning submission flow |
| Tag / pill | Tags are compact metadata; runtime pills combine dots, hollow or dashed styles with text | Passive labels have no interaction focus or loading state; clickable pills behave as actual buttons |
| Switches | Gray track means off, accent means on; thumb moves; hovering the sound switch does not change its on/off meaning | Keyboard focus exists; disabled and loading appearances are not fully unified and must not be claimed as fully covered |

[Approved] Segmented controls retain the established colors: recessed track, raised selected surface, light shadow, and normal/selected font weights 500/600. Do not restore a solid accent-colored selected background. [Shared rules](../public/css/wb.css) lines 1597–1633 define the colors; geometry follows section 2.

[Current] In Settings, a confirmed engine upgrade, session-mode switch, default-engine change, or model and effort save disables its button while the request is pending. The loader replaces an existing button icon or appears before the label. The busy button has `aria-busy="true"`, and the loader stays visible without rotating when reduced motion is requested. During a session-mode switch only the chosen segment shows the loader and both segments are disabled. AI engine model settings feedback wraps below its action row. Other results wrap beside the associated control. Success clears after five seconds, and a failure with its reason stays until retry. Engine feedback is visible while that engine is selected. The upgrade button stays busy through Core restart admission. The upgrade result and any restart failures share one notice. See [Settings action styles](../public/css/wb.css) and [action feedback](../public/js/action-result.js).

[Current] Check controls are 16 × 16 px, with 4 px checkbox corners and fully round radio buttons; selected marks use icon masks. Conversation activity uses a 13 px spinner and three 4 px thinking dots; working-status dots have a breathing animation. Corresponding rules already disable these effects for reduced motion.

[Approved] Confirmation dialogs are titled with their action ("Switch session mode", "Uninstall terminal observer") and use the names shown on screen, never internal values such as `single`/`multi`. The red destructive confirm button is only for deleting, revoking, clearing revoked keys, uninstalling the terminal observer, removing a machine, detaching session hosting, and actions that interrupt running work (switching the default engine or the session mode, restarting a session, and upgrading an engine with affected or unverified running sessions). Saving default models, effort, idle reclaim or the time zone, restarting services for the time zone, upgrading with a known empty affected-session list, and disabling the terminal observer use the primary button. Approved (TG topic 5950).

[Current] The conversation delete confirmation (not the draft one) shows one unticked option, 「先中断正在进行的工作」 / “Interrupt current work first”, between the text and the actions; its 16 px checkbox and label use the body-small size with an 8 px gap. Ticking it stops the running work at once and cancels queued messages for that deletion, and every retry of the same deletion keeps the choice without asking again. While such a deletion runs, the row reads 「正在停止当前工作并删除…」 instead of 「正在等待当前工作结束并删除…」.

[Approved → decisions 19,20,21] Migrate disabled opacity, button focus, and input focus according to decisions 19,20,21; retain current segmented focus and loading treatments. Interaction-state source references: [workbench](../public/css/wb.css), [question controls](../public/css/conversation.css), [question submission](../public/js/wb/chat-questions.js).

## 4. Icons: One Set and Clear Click Targets

[Approved] Navigation, actions, and states use the same icon set; do not use emoji as UI icons. Emoji in message bodies are outside the scope of UI icon replacement.

[Current] The [local icon set](../public/css/wb-icons.css) uses SVG masks with Lucide geometry, a 24 × 24 drawing coordinate system, round caps and joins, and the surrounding text color. No new icon package is loaded at runtime. [Icon helpers](../public/js/wb/plain-text.js) use this same set.

[Current] Regular stroke width is 1.75; small checkmarks use 2.5. The old SVG with stroke width 2 in the sound switch is currently hidden. Measure visible icons and transparent hit areas separately; icon size alone does not determine mobile touch usability.

[Current] Retain current visible icon sizes: regular 16 px, small 13 px, arrows 12 px, input actions 18 px, menus 20 px, mobile navigation 22 px. Retain the checkmark stroke-width exception as well. Icon-only actions retain accessible names; decorative icons are hidden from assistive reading. Selected states must use more than color alone.

## 5. Layout: Readable Content and Discoverable Actions

[Current] On desktop, hover or keyboard focus reveals Copy beside Quote for ordinary sent and received messages. Copy uses the message’s readable text, including attachment names. The action shows a checkmark and Copied for two seconds after success. Clipboard errors show a localized text-selection instruction.

[Approved, zylos-core #2155 §8] Speech appears only when `GET /api/capabilities/v1` reports the capability available. With speech-to-text, an 18 px microphone icon button sits before Send at the control height (40 × 44 px transparent on phones, like Attach), only while the composer is writable. Clicking starts dictation; while listening the icon becomes Stop in the error color, and starting or finishing shows the spinning loader (static with reduced motion). During dictation the input is read-only and Send is disabled; the input's own text is transparent and an overlay aligned to it draws committed text in the normal color and not-yet-final text muted, so interim words appear inside the input. Only committed text enters the draft; unfinished words are dropped when dictation ends. Switching conversation or leaving the page cancels dictation and keeps what was committed. With text-to-speech, agent replies get a 13 px Read aloud icon before Quote, revealed with Quote on hover or focus (36 × 36 px and always visible on phones, before Copy); it shows the loader while preparing, Stop while playing, and one reply plays at a time. Read aloud speaks the reply's readable text without code blocks or Markdown markers. Dictation errors show one localized line in the composer's notice area; a read-aloud error shows as one caption-size line in the error color beside that reply's Read aloud button, so it is visible where the conversation has no composer.

[Current] On desktop, the live conversation activity area reuses the AI message avatar, author and time styles, with the same avatar and body columns. It has no quote action or delivery status. Its time is the later of the recorded activity start and the anchor message timestamp, so it never precedes the message immediately above it. The activity start comes from `working.main.since`, otherwise `working.since`; queued input uses the presentation's unanswered-message start, child-only work can use its subtask start, and handled input uses `awaiting.since`. A newer incoming message or interim reply advances the header time to that anchor's recorded timestamp when the activity started earlier. It uses the instance time zone, never the browser's current time, and adds no timestamp storage. The header is removed with the activity area when nothing remains to show.

[Current] Conversation activity marks for new messages, system instructions, scheduled tasks, other messages, and subtask starts align their 13 px icons and text with the step grid's icon and text columns. They have no separator lines and retain the pale label background, 10 px radius, 12 px description text and existing colors. Long labels stay on one line with an ellipsis within the activity width, including at 390 px.

[Approved Howard Dashboard 2026-11-26] Long content in the conversation stream folds through the shared fold ([fold.js](../public/js/wb/fold.js), `.wb-fold` in [wb.css](../public/css/wb.css)); a page that needs a fold reuses it rather than writing its own. An internal relay longer than two body lines shows its first two lines; the live activity steps show a window of about seven step rows (25 px each) with the newest at the bottom, and the waiting line (such as thinking) stays below the window, outside the fold. The cut edge fades to 15% opacity, at the bottom for a relay and at the top for the steps. Cut content always shows a worded toggle, so a glance tells there is more; it is muted regular text, a quiet aid rather than an accent action (Howard, Dashboard 2026-11-26). Under a relay it reads 「展开全文 ▾ / Show all ▾」 and 「收起 ▴ / Collapse ▴」 in the same place once unfolded. Above the steps it is a row 「› 前面还有 N 步 / › N earlier steps」 (N counts the steps mostly above the cut; the half-faded row at the edge counts as shown) that reads 「⌄ 收起 / ⌄ Collapse」 once unfolded. The toggle is a button, so it is the keyboard path; a click on folded content also unfolds it, but a click that ends a text selection does not. Collapsing scrolls the content back into view when its top has left the screen. Content that fits shows whole without a fade or toggle. While the steps are folded, a new step slides in from below over 220 ms; with reduced motion it appears without movement. Relays and steps fold again when the conversation page is left or another conversation opens, and the steps fold again when the activity ends. The fold changes only presentation: the relay's full text stays in the page for copying and search.

[Approved Howard Dashboard 2026-11-29/30, the phone App's rules] Messages fold by kind, not by author, with the same shared fold ([conversation-folds.js](../public/js/wb/conversation-folds.js) holds the rules). Beside the owner's own exchange (relays, scheduled-task runs, and messages to or from another channel: every message of a hosted conversation, and in Origin the rows of other channels) a message shows two lines; the owner's messages and the AI's replies show twelve, fading into their bubble or the stream. An AI reply that arrives while the conversation is shown stays whole until the conversation is left; a message with a choice, confirmation or form card never folds. Messages to or from another channel take the relay fill in both directions under their 「收到 · X / 发出 → X」 label, and keep their avatar and label on phones. A scheduled task's run (a Dashboard row starting with 「[Scheduled Task: <task id> #<run>]」) is drawn as a received relay under 「定时任务 / Scheduled task」, without the marker line, the scheduler's trailing 「---- After completing this task, run: …」 instruction or a delivery state; with technical detail on, its stored row shows under it as the original message; it cannot be quoted or annotated and is treated as the owner's message for activity. In the owner's conversations two or more such messages in a row (except those with a card) fold into one row in the oldest one's place: a relay-filled button with 「N 条内部消息 / N 条其他渠道消息 / N 条内部和其他渠道消息」 in strong text, then one muted caption line with where they come from (at most two names, then 「等」) and the time span, and a chevron. Clicking it shows the messages, each still folded to two lines, under a muted 「N 条内部消息 · 收起 ▴」 toggle in the row's place. A run the owner opened stays open as it grows; a folded one takes new messages without opening. Jumping to a quoted message inside a folded run opens the run first; seeing the folded row counts as reading its newest message; hosted conversations are not grouped. On phones the row spans the stream; on wider screens it lines up with the bubbles. Everything folds again when the conversation page is left or another conversation opens.

[Current] The workbench consists of a top bar, instance status, notices, main content, and right-hand details. The top bar is usually 48 px; navigation moves to a new row when space is insufficient. The scheduled-task drawer is 480 px wide and positioned according to the actual top-bar height. Settings has separate navigation and content areas.

[Current] The memory browser has file-tree and content columns, with a base file-tree width of 220–300 px. The conversation sidebar is 320 px wide with a 260 px minimum; rich-content cards have a 720 px maximum width. Old top-bar spacing in root styles does not represent the final workbench layout; include later-loaded styles when checking the actual result. With technical detail on, the group backlog and resident file size cards above the memory browser start folded to their title line on every page load, including a refresh; the whole title line is a button with an expand arrow and `aria-expanded`, and each card opens and closes on its own. The open state is kept only while the page stays loaded (switching to another page and back keeps it) and is never stored. In multi mode the memory backlog lists each group with its count of delivered conversations awaiting daily memory dreaming. The memory tree and group details show the corresponding group counts. Single mode shows the Origin backlog only. An aged backlog is one whose oldest pending conversation is more than an hour past the Dream scheduled to read it (the next local day at the Dream hour); while daily dreaming is turned off no backlog is aged, and the counts are still shown. The plain summary reports whether conversations are waiting to be stored. An open backlog card's list is at most 280 px tall and never more than a third of the window (`min(280px, 34vh)`); it scrolls inside the card, with Load more inside that scroll area, and keeps its scroll position when the card is redrawn; the two cards keep their own heights, and the file tree and viewer below take the remaining height at desktop and phone widths.

[Approved Howard Dashboard 2026-11-25] Each conversation-list row shows its group's state as a ring around the row icon, in the color the conversation header uses for that state ([conversation-presence.js](../public/js/wb/conversation-presence.js)): working (including starting) in the working green, idle in the idle color, waiting (queued messages, also on an offline group) in the muted gray, and blocked (signed out, rate limited, recovering, stopping, or an offline group whose start failed) in the waiting amber. The ring is 2 px, 2.5 px outside the icon and follows its corners; a working ring has a quarter gap that turns once every 2 s and stays still with reduced motion. An offline group's icon fades to 45% opacity without a ring; a group whose state cannot be read, a blank draft, and every group except Origin in single-session mode show no ring. Screen readers hear the state after the row text. The list reads the running groups, the offline groups with queued messages and the instance's runtime health when the page opens and on each `groups` or `instance` stream event; reads never overlap, a change during a read is read once more a second later, and a failed read removes every ring.

[Current] Overview derives its global notices from the independent instance, counts, and compact group resources. Account authentication is shown once per engine, including when there are no running groups; supervision pauses, rate limits, full capacity, channel failures, unreadable data, and offline start failures retain their independent meanings. Offline start-failure notices use the group's display name and open its canonical detail. Running rows provide one compact current-action observation: the active tool takes precedence, and without a tool the Overview shows the latest received message excerpt or its receive time using the existing presentation. Raw tool arguments and full received content remain in group detail. The no-response flag is independent of primary state and exposes its recorded start time; Fleet uses the flag count and start evidence for its no-response indication.

[Current] Fleet cooldown clocks wait for the first instance metadata response, then use the instance time zone (UTC fallback when the reported zone is unavailable). A time-zone correction repaints the cards even during pointer hover. Terminal history entry headers and session labels share the same instance-local date and minute format. Memory budget rows for identity and references display character and estimated-token usage against the startup display limits, with a warning at 80% of either dimension. Their bars use the larger fraction; over-limit text explains the startup display consequence. At desktop and phone widths, budget labels and wrapping usage values share the first row, with the bar and status on separate full-width rows. Every budget bar spans the same card width, independent of its value or status text. Other file sizes retain B/KB/MB with 1024-based arithmetic. Default AI settings hide the entire effort field, including its label and select decoration, when the selected model has no effort options. The cache-hit chart marks each finite daily value with no finite neighbor, including zero and values separated by missing days. Contiguous values remain lines and missing days remain gaps.

[Current] Mode-blocked timestamps, technical state/flag tooltips and API-key creation/last-use clocks use the instance time zone, including when their wire values are UTC ISO strings.

[Current] The instance mode comes from the core session-mode status object. CPU and memory tooltips name their measurement source independently as host or container, since an unlimited container can use a host measurement for either resource. Visible percentages keep their existing compact icon-and-number format. Version settings use the installed and available versions for the selected engine and Zylos.

[Current] Canonical group detail shows the observed model and effort, the running CLI version, and a readable restart-needed explanation when an installed CLI or configured runtime, model, or effort change is awaiting restart. Technical detail additionally shows the installed CLI version and available update. Target actions stay disabled until canonical detail has loaded; a confirmed stopped Origin retains its existing restart action. Optional stored-message and configuration read failures show their own source error without replacing the group detail. These facts come from group detail; Overview rows retain the approved compact list contract. Settings loads only the bounded running rows' details to display override provenance and preserves an unknown result when a detail cannot be read.

[Current] The group configuration editor starts with a single Follow global default checkbox above the AI engine, model, and effort controls. AI engine sits on its own row above model and effort. Model and effort share a 2:1 row above 760 px and each fill their own row at 760 px and below. All three dropdowns use the shared Dashboard style and fill their field. Labels use 13 px type with a 20 px line height on desktop and 14 px with the root line height at 760 px and below. They use the 500 control weight. The engine and model dropdowns show concrete effective values rather than per-field Follow global default entries: when Follow global default is checked, they display the current global default engine, model, and effort while remaining selectable (when the model explicitly has no effort options, the effort field is hidden). Changing any engine, model, or effort control unchecks Follow global default and marks the session as customized; changing values back does not re-check Follow global default. Re-checking the top Follow global default checkbox is the sole path back to following the global default, previewing global defaults and resetting both runtime and model overrides on save. When the catalog is unavailable, the model field accepts a typed model ID. The form has one Save and one Cancel.

[Current] A running group uses one restart confirmation for the whole form. The editor stores any change that does not affect the current run first. It shows the save result and the separate restart result reported by Core. If the second write fails, it shows the setting already saved alongside the error.

[Current] Workbench engine labels use the registered product names Claude, Codex, and Antigravity. Fleet quota bars identify the engine the quota belongs to. A newer peer’s unknown engine ID appears with its first letter capitalized.

[Current] Cards and tables distinguish hierarchy through heading rows, borders, and whitespace. Empty states, errors, and loading hints belong in their page's content area; see section 7 for copy and section 3 for loading appearance.

[Current] Overview separates running and offline groups with the existing segmented-control family. The mutually exclusive primary status and independent queue, blocking, capacity, start-failure, unreadable and no-response flags share the row's status area; flags stack or wrap within that cell. Loading more offline rows preserves the loaded depth on refresh. Fleet cost summaries and cards show today and seven-day costs; they have no session-cost cell or tooltip. Instance cards omit Origin child-agent badges and counts, model, effort, context percentage and rotation threshold in both plain and technical views; they require no Origin-detail request for those removed displays. Offline groups waiting for capacity keep the readable waiting-slot explanation in plain detail. Group details show today and seven-day usage; the Usage page includes the weighted cache-hit curve alongside the existing charts. In the Usage summary, the cost total's muted "Including Other $X" line folds open, with a trailing 13 px chevron that turns down, to one caption row per caller (components by name, memory dreaming, conversation naming, inference without a component, other callers by name, unlabeled) with its cost right-aligned in tabular figures, behind a 2 px line rule. It starts folded, keeps the reader's choice while the page stays open, and folds again when the page is left or another instance is chosen; at 390 px the rows span the card with costs under the number. An answer without the breakdown or with nothing to split shows the plain line; one without `otherCost` shows no line.

[Current] Idle reclaim settings are editable in both configured session modes unless an environment override makes them read-only. In single mode the value applies to Origin; instances awaiting mode migration remain read-only.

[Current] Status cards (the drawer's Now card, attention items, the schedule error card and warning rows) carry a full 1 px outline in the shared status-card outline tokens (§1.2) instead of a colored bar down one side; a working Now card adds a faint green fill and green tool icons. Selection side lines on selected rows are unchanged. In a task's delivery history, successful bars use the delivered green and running bars the idle color, matching the list cells. (Howard, TG topic 5950 msg 9721)

## 6. Responsive Layout: Tasks Remain Usable on 390 px Mobile Screens

[Approved] The 390 px mobile interface must not have unintended overflow, clipped text, or obscured actions. Check touch targets separately from visible graphics; wrapped toolbars must still satisfy same-row height and centerline requirements.

[Current] At 760 px and below, bottom navigation shows Overview, Chats, Usage, and More. With another agent configured, Fleet appears first and takes the place of the Agent Fleet row in More. More lists Schedule, Memory, Settings, and, when applicable, Agent Fleet, followed by the Technical details and Dark theme switches. More stays selected on Schedule and Memory, and the top bar shows the current page title. The Terminal observer opens from session group details in Technical details mode on desktop and mobile.

[Current] At 760 px and below, Schedule opens to Overview (statistics, seven-day deliveries, and the upcoming timeline). Tasks shows the filters and list, and its tab displays the total task count. Both tabs share the New task action when editing is allowed. Touching a timeline dot or band shows its task label beside it. Tapping the label opens the detail. At wider widths, both sections are visible together. Mouse and keyboard activation open the detail directly.

[Current] Task names in the Schedule list use a muted terminal icon for scripts and a muted message icon for prompts. The icon matches the name's font size. The subtitle aligns with the name and shows the first command line in 10.5 px JetBrains Mono for scripts or the first prompt sentence in the regular caption font. Long names and subtitles truncate with an ellipsis.

[Current] The task list also shows a scheduled script's timeout. Its detail shows the full command in a read-only monospace block that preserves newlines and wraps long lines. A default timeout is labelled as such, and the Content section appears when a failure prompt is present. Script actions include pause, resume, and delete according to task state. Edit and reschedule-and-re-enable appear only for prompt tasks.

[Current] More → Settings opens a full-width list of sections in desktop order. Each row has a section icon, title, short description and chevron, with an unsaved price count when applicable. The row and the square Back to sections button each have a minimum 44 px target. In a section, the Back button and title stay under the top bar while the page scrolls. Returning to the list keeps unsaved changes. Agent Fleet displays instance status and layout controls. Machine management is available in Settings under Other machines. Conversation focus mode hides the workbench top bar and bottom navigation; the message input area handles safe areas and keyboard space separately.

[Approved → decisions 3,4,13] Ordinary mobile single-line controls (buttons, inputs, search, dropdowns, dates, segmented outer tracks, interactive chips, and icon actions) have a minimum interaction frame of 36 px and are standardized on 36 px; large fields and same-row submit buttons are also 36 px. Navigation elements such as settings navigation and top-bar icons remain 44 px. Mobile composer is the decision 04 exception (msg 736): retain the 44 px-high message input, 40 × 44 px attachment button, and circular 44 × 44 px send button. Do not compress multiline options; textareas continue growing with content. Retain negative margins that enlarge mobile hit areas; preserve existing page behavior for wrapping and grouping entry points.

[Approved] Existing conversations with group details expose the same AI configuration editor beside Send on desktop, above the compact footer for external channels, and in a bottom sheet on phones. On phones, focusing the message input expands the composer to a full-width input row and an attachment, configuration and send row below. Closing the editor or leaving the composer restores the single row. External channels show the configuration button in a 40 px footer plus any safe-area inset. The button uses the group detail summary, and both surfaces reread saved settings. Read-only groups can open the editor with Save disabled. Drafts without a session group have no button.

[Current] The Dashboard home-screen entry opens in standalone mode. The app uses the existing page background tokens for browser theme colors and paints the iOS status-bar area as part of the page. The phone shell and conversation header absorb the top safe area within their own surfaces. Navigation, the composer and bottom sheets absorb the bottom inset, and the settings list and sticky section title sit between the safe-area-aware top and bottom bars. On wider screens, including landscape phones and tablets, the desktop header and page content also respect the safe area. Header fitting measures the usable row inside its padding, and full-width detail panels keep controls inside the left and right insets. These insets supplement the existing control and spacing values.

[Current] Dedicated layout references: [mobile navigation](../public/js/wb/mobile-navigation.js), [workbench media queries](../public/css/wb.css), [conversation media queries](../public/css/conversation.css). For fixed input areas, also check safe areas, visible height, back actions, and keyboard opening. Intentional internal scrolling in charts or tables must stay within their containers.

[Current] On phones, Settings' price and key tables keep every column and scroll sideways inside their card. While columns are still hidden to the right, the right edge fades out ([scroll hint](../public/js/wb/scroll-hint.js) sets `data-more-right`); scrolled to the end, the fade is gone. Markdown tables in conversation messages scroll inside their own box, with cells at their natural width up to 18em, so a wide table does not squeeze its cells to one character per line. Text fields, number fields and dropdowns are 16 px on phones (decision 14), so focusing one does not zoom the page.

[Approved, TG topic 5950 msg 7034] At 760 px and below, ordinary AI replies fill the message stream. Plain text and Markdown use the stream surface, while forms, choices, charts and other rich blocks keep their own cards. The single metadata row follows the content with a 36 × 36 px Copy action, the time and the active quote marker. The working area also drops the avatar and author and places its time below the activity. AI reply text supports native selection, and swiping left still quotes it.

[Current] Multi-series conversation time charts use a wrapping HTML legend below the plot. The series buttons use the regular 30 px desktop and 36 px mobile minimum heights and keep the series swatches. A crossed-out label marks a hidden series, and the last visible series has a disabled button. Show all appears while any series is hidden. The data disclosure lists every series. When a chart repeats a series key, each button controls its own series by position and the selection lasts only while that chart is open.

[Current] Line charts label each visible series' last value 9 px right of its last point. When lines end close together, the labels are spread to keep their centres 15 px apart, in the same top-to-bottom order as the lines, centred on where the lines end and kept within the plot area. A moved label gets a 1 px leader in its series colour from the edge of the end point to just before the text; leaders are drawn beneath all labels. Labels that do not collide stay level with their points.

[Approved, OpenMax forms 1790221373553 and 1790221373634] Metric tiles show the label, the current value with its unit, then the earlier value (labelled 旧值 / Previous unless the sender names it) and the change with its arrow and period. The arrow and number use neutral text colors; only a sender-set assessment adds the success, danger, warning or accent color, and a missing value shows “—”. Read-only diffs show one file per card: change badge, path (old → new for a rename), +added −removed counts, optional summary, then hunks headed `@@ −old +new @@`. Text is literal (HTML is shown as text), wraps instead of truncating, keeps empty lines, and `omittedRows` adds “N more lines not shown”. When the card is at least 720 px wide it defaults to side by side with a small segmented toggle for inline; narrower cards show inline only and have no toggle. The choice is remembered per block while the page stays loaded, so a narrow-then-wide window returns to it, and a reload restores side by side. Inline, a replaced line shows as a deleted row followed by an added row. Diff cards have no other actions.

[Approved, OpenMax topic msg 1790221456654] When a composed message is narrower than 560 px, `columns` rows collapse to one column, except a row whose direct children are all metric tiles, which keeps two tiles per row. Three tiles show as two, then one at half width; an all-metric sidebar row shows two equal tiles. Any other direct child keeps the row to one column, including a section that holds metrics and a block shown as unsupported or that failed while rendering. Wider messages are unchanged.

[Approved, TG topic 5950 msg 7034] On touch-first phones, touch and hold a message you sent to open a popup by the bubble with Copy and Select text. A tap outside closes the popup. Copy feedback appears below the bubble. Select text opens a full-screen view with the formatted message body and native text selection. Quote and attachment cards stay in the conversation. Copy still uses the readable Markdown source. The back action and browser Back close the view at the same conversation scroll position. Messages sent by the user retain their bubble layout, and internal message cards retain their own appearance. Desktop pointer behavior remains available in narrow windows.

[Current] External inbound messages with a display projection show the sender's words, the quoted reply when present, and localized original-channel attachment labels. The message card uses the existing details fold below the body. It starts closed and opens to show the stored content as text. Its label is “Technical details” in English and “技术详情” in Chinese.

[Current] With a detail drawer open, the remaining Overview board uses stacked rows through 1399 px so search and range controls do not overlap the drawer. At 390 px, primary status and flags wrap inside the existing grid cell without widening the page. The running/offline selector retains the approved segmented-control dimensions and focus states. Status pills wrap long labels and duration within their existing width, including untranslated keys while a language pack is unavailable.

[Current] Technical group detail retains its folded diagnostic evidence for starting, stopping and unknown states, and for blocked, waiting-slot, start-failed or unreadable flags. A diagnostic flag can coexist with an idle or working primary state; it does not replace that state.

[Current] Fleet defaults to cards and remembers the selected view in the browser. Both views show twelve machines per page, with this machine first and the others in the order the server returns (registry order). At phone widths, the top bar shows the page title and the main heading remains available to screen readers. The summary shows counts and costs across all pages. A click anywhere on an online card or list row outside its own controls opens that machine's Overview, at desktop and phone widths; problem rows, buttons and links inside keep their own action, and a click that ends a text selection opens nothing. Online cards take the accent border on hover. Offline names are text and their cards retain Refresh status. At phone widths, list rows pair the machine name with its state and place group count, condition, quota and today's cost directly below. The online row is one link target. Desktop list host metrics appear with Technical details.

[Approved Howard Dashboard 2026-11-26] Every machine has an avatar: its uploaded picture, or the first letter of its name on its fleet colour ([machine avatar](../public/js/wb/machine-avatar.js)). Fleet cards show a 32 px avatar before the name and list rows a 24 px one; the status dot sits on the avatar's lower-right corner, and an offline machine's avatar is greyed. This machine's card is marked only by the 「本机」 tag beside its name, with no second 「本机」 line. A machine opened from the fleet shows a 20 px avatar before its name in the desktop header. The conversation page header shows the viewed machine's 32 px avatar, without a status dot, left of the conversation title at every width, in place of the old channel icon (the subtitle still names the channel) (Howard Dashboard 2026-11-28, matching the phone App). 换头像 opens a crop dialog in the shared modal: drag and zoom the picture inside a circle, see it at the three fleet sizes, and save a 256 × 256 square cropped in the browser. Dashboard stores the avatar as WebP when conversion succeeds. At 600 px and below the dialog is a bottom sheet. There is no remove action; a new upload replaces the avatar.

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
| Connection | Conversations use “实时更新已连接 / 实时更新未连接 · 轮询中”; these do not imply that work is in progress |
| Runtime | “忙碌 / 空闲 / 等待 / 启动中 / 未运行 / 运行中 / 未知 / 异常”; the legend uses “空闲（运行中）” |
| Supervision paused | When the restart-request file is unreadable, show “监管已暂停新动作” (supervision has paused new actions) in the existing Overview attention area and Fleet card reason slot, using the warning color in both places; remove it when the file becomes readable again. Pausing new actions does not mean that the currently running session is unhealthy; preserve the existing runtime-status text and color |
| Login | “未登录 / 状态未知 / 已登录”; do not label every logged-out state as offline |
| Work display | “正在工作”; scheduled tasks use “正在执行定时任务” on desktop and “定时任务” on mobile; preserve background subtask counts |
| Delivery stage | “已入库 · 待投递 / 已入库 · 投递中 / 已投递到运行会话 / 已入库”; stored does not mean delivered, and delivered does not mean task complete |
| Failure and verification | “已入库 · 投递失败，不会自动重发”“已入库 · 认证拒收，不能重发”“状态待核对 · 请先核对再决定重试”“未入库 · 已保留输入”; short and full versions are not mechanically interchangeable |
| Scheduled tasks | Distinguish task status “已失效” from delivery result “送达失败”; do not group them as the same failure |
| Empty and unknown | “选择一个记忆文件查看内容。”“本机还没有定时任务”“没有符合筛选的事件”“暂无对话” are distinct empty states; unknown usage must not display as 0 |
| Actions | “刷新”“核对投递状态”“刷新状态”“刷新记忆目录”“应用” describe different actions; do not replace them with one word to achieve equal widths |

[Current] When the initial Overview request fails and no data is available, show “数据读取失败” (data read failed) only in the list area, reusing the `wb-attention-item wb-attention-problem` error card and `alert` warning icon, with a text contrast ratio of at least 4.5:1 in both themes. The error card and search-toolbar content share horizontal margins: 16 px on desktop and 12 px on mobile; preserve loading and successful empty states. If a refresh fails after data has been loaded, retain the previous data in the list and report the failure in the top bar. A successful request with no groups shows “暂无活跃组” (no active groups), not a read failure; other issues remain visible in the bar.

[Current] Overview groups keep their displayed order while the page is open. New messages update displayed rows in place. A compact “N groups have new messages” button above the group rows uses the same horizontal margins as the group selector. Opening the list, switching sides, or activating that button reads the first page in the latest order. Both sides load additional rows on demand. The Terminal Observer picker also offers additional running groups on demand, using the standard button alongside the group selector.

[Current, TG topic 5950 msgs 7486, 7540, 7593, 7628, 7817] The conversation sidebar places name search and the new-activity notice above its scrolling rows. Both tabs load more rows at the bottom. On hover-capable desktop layouts, an eligible row replaces its timestamp with an ellipsis button on hover, keyboard focus, or while the menu is open. On phones and devices without hover, the button is visually hidden until keyboard focus and remains available to assistive technology. Hold an eligible row with touch or pen for about half a second to open its actions. Moving the pointer first leaves the gesture to scrolling or swipe-to-delete. At widths up to 760 px the actions reuse the header menu’s bottom sheet. At wider widths they open beside the button or the held row. Either tab offers Pin or Unpin where supported, and deletable Mine rows use the existing confirmation from Delete. Swipe-to-delete, deletion status, and retry remain on the row. Pinned rows, including Origin, show a 12 px accent triangle fitted to the rounded top-left corner of the conversation icon. Pinned rows follow the same activity order as ordinary rows, newest first, and cannot be reordered by hand; Origin stays fixed first (Howard, Dashboard 2026-11-30). Touch retains scrolling and the existing phone swipe-to-delete gesture. Search results follow activity order and show the triangle. A message sent from the open page moves its conversation to the front of its section (pins or ordinary rows) without adding to the notice. Other activity updates rows in place; a row that would move within its section counts in the notice. The notice refreshes the list in its current sort order and uses singular and plural wording in English. Unread dots appear in Mine only, at the right of the preview line directly below the timestamp. The preview truncates before the dot. In Mine, an inbound Dashboard message has the “You:” preview prefix and an eligible inbound message from another channel has the “Received:” prefix. Outbound Mine previews show the message text alone. The message stream opens at the unread divider when present, and its down arrow jumps directly to the latest page. The down arrow hides once the reader has reached the start of the latest message (its top is above the stream’s bottom edge) or the stream is at the very bottom, and a message counts as read once its start or its end is in view; the stream still follows new content only while it is at the very bottom (Howard, 2026-11-29). The unread dot, message count and divider use outgoing Dashboard replies to the open conversation's own address after the saved read position. This includes Origin in both session modes. The divider sits above the oldest qualifying reply. Hosted messages and internal relays leave the badge and divider unchanged.

[Current, Howard, Dashboard 2026-11-28] On every page except login, the browser tab title prefixes the number of this machine's unread Mine conversations, as in “(3) Zylos Dashboard”, and is plain with none; the number is the Mine summary's `unread_conversations`, which reflects replies to each conversation's own Dashboard address and is shown on the App's machine row, it counts this machine also while another machine is viewed through Fleet, and a failed read keeps the last title.

[Current] Ordinary conversation push failures reconnect the conversation subscription with backoff. An established stream reconnects directly; only a failure before opening needs an admission-status probe. Only an explicit HTTP 429 admission response opens the ordinary stream while conversation polling continues; the page periodically retries the conversation subscription. Reconnect timers, admission probes and subscription changes retain their lifecycle ownership.

[Current] Chat history remains usable when optional group status has no reading, including newly created groups not yet in the snapshot. Existing historical imported groups use canonical detail to read their catalog-backed status. A same-conversation refresh preserves an unfinished readiness catchup and retries it immediately through the existing scheduler; it does not wait for the fallback polling interval or carry the hint into another conversation.

[Current] A cancelled inbound message has a neutral close icon and the localized Cancelled label in the message status row. Its delivery state is final, so the row has no status-check action.

[Current] The AI engine card lists each engine and its sign-in state in one dropdown. It opens on the saved default, which is identified in the option text and with an adjacent Default badge. Selecting a different engine shows Set as default and switches the version and model settings shown. A successful switch moves the badge in place. A rejected switch shows the Core error beside the dropdown and keeps the selection available to retry. Model settings keep separate drafts and save or undo only the selected engine’s changes.

[Current] Saving a default engine or model refreshes the running groups and their overrides before choosing whether to ask. If running sessions inherit the default engine, saving a different engine opens the restart confirmation with the affected count. With a complete list and zero affected sessions, the card saves directly. The saved result appears next to the engine selector and shows each rejected or unverified immediate restart with its session name and Core reason. Long names and reasons wrap inside the card.

[Current] Group settings and the conversation quick editor show the server command and a Check again button when a newly selected engine is installed on demand and its version has never been read. The note follows the engine field and its button wraps to the next line when space is limited. The command wraps at spaces, with a group key wrapping internally only if it exceeds the line width. Save becomes available when the selected engine is found. The existing group setting remains valid if its engine cannot be found.

The AI engine dropdown initially shows State unknown for engines without a health record. Check sign-in appears below the dropdown when any engine lacks a health record. Pressing it checks those engines alongside the version refresh. Each affected option shows Checking... and updates independently to Signed in, Not signed in or State unknown.

[Current] Group configuration for Origin uses the same confirmation and result as other groups. A stopped Origin shows the next normal start notice after saving. Default settings show configured model and effort. A default model save uses the settings confirmation to count and name the running sessions on that engine that inherit the model. A model-only save with a known empty list skips the dialog. A confirmation lists immediate restarts only for affected model changes. The card shows unsuccessful or uncertain immediate restarts with their reason. The saved message mentions next-start effort and next-rotation thresholds only when those settings were saved. Pool displays contain only used and capacity values, without source or capacity-calculation explanations.

[Current] When a running group started with its saved model override reports a different model, group detail and the group configuration editor say “实际运行 {observed}，与已保存配置不一致” / “Actually running {observed}, which differs from the saved configuration” in the warning text color instead of a pending or applied state, and the save result uses the same sentence. When the live model catalog no longer offers a group's saved override, the editor shows “已保存的模型 {config} 不在当前可选列表中，请重新选择或跟随全局默认” / “The saved model {config} is not in the current list of available models. Choose another, or follow the global default.” in the warning text color above the model row and keeps the saved selection. When a group has no saved override and the catalog no longer offers the saved default of its runtime, the editor shows “这个 AI 引擎的默认模型 {config} 不在当前可选列表中，请到 AI 设置修改” / “This AI engine's default model {config} is not in the current list of available models. Change it in AI settings.” in the same place and color. A failed check uses the existing catalog message with Retry. These notes reuse `wb-note` and `wb-txt-warn` and wrap within the editor at 390 px.

[Current] Runtimes offering a custom default model show its role model and effort controls under the Default Model selector. These use the group editor's role rows, with two columns on desktop and stacked fields on mobile. Saved role selections are shown when reopening settings. While the account options load, the role area shows a status. If customization is unavailable or its options fail to load, show the corresponding message and allow choosing a standard model. A failed load offers Retry.

[Current] Runtime, connection, login, and delivery use distinct business copy; preserve the distinctions above.

[Approved → decision 22] Standardize Chinese loading copy on “…”; retain “...” in English. Errors state the outcome before the action. Migrate only in PRs authorized to change copy, preserving interpolation and action conditions.

[Current] Automatic naming and deletion safety checks explain permission refusals without suggesting a retry. Naming retains its existing network/unknown-result and temporary-failure messages; raw error details remain folded in the technical view. These explanations share the scheduled-task permission mapping. Scheduled-task permission refusals show only the localized explanation, without appending the raw server message; other error details retain their existing formatting.

[Current] The AI engine card shows and upgrades the selected engine’s CLI. If an engine installed on demand cannot be found, the card shows its version as unknown and hides the upgrade action. The server command and Check sign-in button appear below the selector when that engine is selected as a candidate for default. The version row, upgrade action and confirmation use the registered runtime display names Claude, Codex and Antigravity. The Antigravity version row states that update checks are unsupported. A missing runtime name uses the localized unknown label in confirmation. Confirmed upgrade failures and deadlines retain their specific outcomes. Lost responses and unconfirmed upstream errors identify the runtime and show an unknown outcome.

[Current] The upgrade dialog lists the running sessions using the selected engine before the upgrade runs. Long lists scroll inside the confirmation while its actions stay visible. The card shows the upgrade result and any unsuccessful or unverified restart. With a known empty list, the confirmation uses the primary button and Core checks for affected sessions before upgrading. A nonempty or incomplete list uses the destructive button. After a confirmed upgrade, Core checks again before submitting restarts.

[Approved] The AI engine version row starts 12 px below the selector row when no notice intervenes. The upgrade action sits 8 px after the installed version and wraps to the next line when space is tight. Hide the action when the installed and latest versions are both known and no update is available. Show the target version in the action when an update is available. Use the plain upgrade label when either version is unavailable or checking is unsupported.

[Current] AI settings labels a missing version “版本未知” / “Version unknown”. If the runtime supports installation on demand, the note beside the regular “设为默认” / “Set as default” action explains that continuing installs the engine first if needed. An engine known to be signed out shows the sign-in guidance and its default action is disabled, including when the version is unknown. The existing affected-session confirmation describes the switch and its restarts. The operation line describes a switch in progress. After an interrupted reply, the result reports the observed default and version.

[Current] The time zone card uses one editable dropdown beside Save, at the same control height. Opening the dropdown shows regions and the countries covered by each time zone. Typing filters by time zone name, country code, or legacy city. Exact country-code matches appear first, with regional grouping in both sets of results. Arrow keys move through results, Enter selects, and Escape or leaving the field closes the list and restores the selected value. The list scrolls within the available viewport space. Hosts without a selection table use the same dropdown with the existing fallback names. An out-of-table saved time zone remains visible when it can be read, with a note explaining what happens on the next managed container restart.

## 8. Review Checklist and Browser Gates

[Approved] Read this document before every visual change, check delivery against all eight sections, and update affected rules. The approved requirements in the decision list govern the 22 decisions; historical values help locate migrations. Documentation-only changes do not introduce product mechanisms or site-wide tests.

### 8.1 Self-Review of All Affected Visual Areas

- [ ] [Approved] Identify the rules for colors, radii, shadows, spacing, fonts, dimensions, states, icons, layout, responsiveness, and copy individually; changes match approved values, with a clear purpose for each exception.
- [ ] [Approved] Record the page, row, controls, outer-frame heights, and centerlines for every actual row of mixed controls; outer-frame heights within each row are equal, centerline deviation ≤ 1 px, and segmented comparisons use the outer track rather than only the inner buttons.
- [ ] [Approved] Provide static screenshots for each changed page at 1280/390 px × light/dark, without hover or focus; cover the pages, tabs, menus, and drawers actually changed, and put images and measurement tables in the PR description.
- [ ] [Approved] Check actual hover, keyboard focus, selected, disabled, loading, and error states by family; mark families without the relevant capability as not applicable. Static styles alone do not prove interactions pass.
- [ ] [Approved] At 390 px, verify no unintended horizontal scrolling, text clipping, or obscured buttons; menus open and close, and keyboard focus is visible. Record graphic dimensions and hit areas separately. Ordinary mobile single-line interaction frames are 36 px; large fields and same-row buttons are 36 px on desktop and mobile. Mobile navigation elements such as settings navigation and top-bar icons remain 44 px. Under the decision 04 exception (msg 736), mobile composer retains a 44 px-high input, 40 × 44 px attachment button, and circular 44 × 44 px send button. Do not compress multiline options; textareas grow with content, and negative margins for mobile touch-target expansion remain.
- [ ] [Approved] UI uses a single icon set without emoji icons; icon-only actions have names and resized buttons have equal width and height (desktop compact 26 × 26 px, regular/top bar 30 × 30 px; TG topic 15); question option chips remain desktop 32 px; the interface has no development-plan numbers or internal jargon; delivery and execution states remain distinct.
- [ ] [Current] For charts, check text, gridlines, series, and tooltips in both themes; for existing animations, check that states remain readable with reduced motion.

### 8.2 Required Browser Assertions for Height Implementation

[Approved] In an isolated environment, use actual product code and a real browser to assert, at minimum, equal outer-frame heights and centerline deviation ≤ 1 px for these representative rows:

| Page | Same-row controls that must be compared |
|---|---|
| Overview | Search field and time-range segmented outer track |
| Usage and costs | Range segmented outer track, start/end dates, Apply button |
| Scheduled tasks | Segmented outer track, dropdowns, search, or other controls in the filter row |
| Conversations | Top switch outer track and same-row actions |

[Approved] Also assert the approved size tier independently of the CSS tokens: desktop compact 26 px, regular 30 px, large fields 36 px; ordinary mobile controls 36 px and mobile navigation 44 px. Check search inputs remain inside their outer frame. Assert changed icon-only button widths equal their heights, and record their identities and dimensions in the survey. Include configuration and rename states, and record the engine dropdown row, activity visible/hit geometry, question family, composer, multiline, and content/navigation exceptions explicitly. Equal peer heights alone do not establish the correct tier.

[Approved] The same assertions must fail against the old CSS. Review mutation tests provide the negative control; do not rewrite product source at runtime to introduce errors. Tests call actual product entry points rather than re-evaluating source code.

[Approved] When changing mobile or responsive layouts, run the affected gated browser tests (`ZYLOS_CHAT_INTEGRATION=1`), covering at least 390 px. If they cannot run, state the specific reason and remaining checks; static checks cannot substitute for a passing result.

[Approved] JS and CSS use stable URLs with `Cache-Control: no-cache` and ETag validation; HTML remains `no-store`. Delivery records actual test files, commands, pass/fail counts, and exit codes. Keep inventory tables, retest tables, screenshots, and test logs in the PR; do not commit evidence artifacts to the repository.

[Approved] Run only checks relevant to this revision's scope and proven to be isolated. Organize tests according to the repository AGENTS.md rules for locations, naming, and lifecycle; do not touch live resources. For documentation-only revisions, state that there are no product or responsive changes, and check links, rule statuses, and the complete PR diff.

### Component sandbox permissions

The profile drawer shows last use in the instance time zone, two additive presets and a warning about local process impersonation on the host. All read-only excludes conversation content, memory files and terminal history. Both presets exclude memory and schedule writes. These highly sensitive rows require separate confirmation with the consequences spelled out. A preset collects its new sensitive grants into one confirmation. Cancelling leaves the draft unchanged.

Checkboxes toggle individual grants. A segmented control selects the component's own channel or all channels for group reads, group control and schedule reads. A broader scope requires confirmation. The capability and exclusion descriptions follow the selected scope. Preset buttons and segment tracks use the regular 30 px desktop and 36 px mobile heights. The drawer keeps its scroll position as the selection changes.

The denied-request list shows the component, a localized outcome and reason, and the fixed-boundary status when applicable. The action, target, diagnostic code, first and last occurrence in the instance time zone, and occurrence count are available in a collapsed Details disclosure. The grant dialog lists the component, action, target scope, and when the grant takes effect, followed by permission details and any sensitive-grant acknowledgment.

For a hosted session notice, the denial row shows why review is unavailable when it cannot resolve a current host. The grant dialog shows the exact source group and checks its current host when opened. The dialog explains that subsequent notices follow the source group's active host. The component profile displays hosted notice grants using removable tags and applies removals through the existing Save flow.

The Denied requests view also shows a read-only Network errors section. Its summary identifies DNS resolution failures and explains that no sandbox grant is needed. Each row shows the component, domain, recorded resolver error code, occurrence count, and first and last occurrence in the instance time zone. The list fits its content when short. The section has its own refresh control and can load more results when another page is available. While the section is visible, including its empty state, the denied-request list scrolls within its section on desktop and is capped at 45% of the viewport height on mobile.

Own-channel message sending is shown as status text, and control notifications have a single checkbox. A grant that is always effective on the host has a checked, disabled row with a passive 「宿主机上默认生效」 tag, even when the profile lists it. Live instance updates follow the instance-read grant and live aggregate counts follow the counts grant.

The grant dialog for own-channel control notices describes the allowed recipients and the restrictions on keystrokes and cross-channel delivery. The automatic-upgrade dialog uses the profile's existing risk copy and the sensitive-grant acknowledgment checkbox. Confirm is disabled until the owner checks it.

Public web route validation and alignment messages appear beside the route list. The drawer uses the existing saved and pending restart states when a public web grant changes.

Putting a Host component in the sandbox opens a switch dialog. It lists the default grants, then each permission the switch would add as a checkbox, all checked, followed by a note that the sandbox uses its own home directory and the component may need to sign in again. When Core reports an upstream proxy problem, its warning is the last item above Confirm, in a bordered warning block that uses the same tokens as the page's warning rows rather than the dialog's paragraph style. Each sensitive Dashboard API row carries the 「敏感」 tag. Its acknowledgment checkbox appears while the row is checked, and Confirm stays disabled until every shown acknowledgment is checked. While the request is pending the checkboxes and Confirm are disabled; a refused request shows its reason in the dialog and unlocks it. An accepted request closes the dialog, and the drawer follows the switch, which runs on the machine. When the component cannot be switched, the drawer disables 「在沙箱中运行」 and shows the reason in plain words below the actions; on a machine whose Dashboard predates the switch, the reason is to upgrade Zylos first.

While a switch runs, whether it was started from this page, another browser or the agent's command line, the drawer shows its current step (preparing, installing dependencies, switching, or recovering after an interruption) as a status line, the assign button reads 「切换中…」 and is disabled, the restart and remove actions are disabled, and Save is disabled with a hint. Undo and Save stay together at the right end of the save row; when the hint is too long for one line, both buttons wrap to the next line as a group. The drawer refreshes the component every few seconds until the switch ends. A failed or interrupted switch stays as a red status line with its finish time and, when Core recorded one, the reason in plain words (an unrecognized error code is shown as is; Core's catch-all code adds nothing), until the next switch; the line says whether the component is still on the host or needs attention because returning to the host also failed. A successful switch, with the reminder that the component may need to sign in again, shows only in a drawer that watched it finish.

### API keys in Settings

Component attribution appears below the key name and wraps within the name
column, including long component names. The scope badge stays in its own column and displays “No permissions” when a custom key has no recognized permissions.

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
