# Numbers

This document states how AgentSplit sets numbers on the web and on the iPhone. Both set their text in Geist Sans. The rules follow Apple's Human Interface Guidelines and Apple's talks on the San Francisco fonts. `test/number-typography.test.ts` checks rules 1 and 5 and the use of the shared primitives in the source, and `test/ios-fonts.test.ts` checks that the iPhone sets every text in Geist through one chokepoint. Review checks the other rules.

## Sources

- [HIG, Typography](https://developer.apple.com/design/human-interface-guidelines/typography): "In a running app, the system font dynamically adjusts tracking at every point size." Use the built-in text styles, so that text supports Dynamic Type. Show hierarchy with weight, size and color, and prefer the Regular, Medium, Semibold and Bold weights. Use few typefaces.
- [Introducing the New System Fonts, WWDC 2015](https://developer.apple.com/videos/play/wwdc2015/804/): numbers in San Francisco are proportional by default. Monospaced (tabular) numbers "make everything align" in tables and columns, and they "stay put" when a value changes, where proportional numbers "wiggle around". A number in a static label or in running text, such as a date or a count, uses proportional numbers.
- [The details of UI typography, WWDC 2020](https://developer.apple.com/videos/play/wwdc2020/10175/): override the system's tracking "only in exceptional cases", and custom tracking must be size specific.
- [`monospacedDigit()`](https://developer.apple.com/documentation/swiftui/text/monospaceddigit()): fixed-width digits for one text; other characters stay proportional.

## Rules

1. **Every amount is a figure.** An amount, a balance, a total, a share or a settlement uses tabular lining digits everywhere, also inside a sentence. Amounts are compared across rows, and the forms recompute them as people type.
2. **Other numbers are figures only in a column or when they change in place.** The day in the expense list's date column, the times in the activity log, the percentages and counts in the stats tables and the storage meter are figures. An amount being typed, a payer's part and a split weight are figures too. A date or a count in a sentence ("12 expenses", "3 people", "Expense dates · Jan 3 – Mar 9") keeps the font's proportional digits. On the iPhone, a sentence that holds an amount sets only the amount as a figure, with `Text(...).figure()` inside the sentence.
3. **No custom tracking on numbers.** Figures keep Geist's own spacing on both platforms: Apple's tracking table belongs to San Francisco's spacing and does not carry over to Geist.
4. **Hierarchy by size and weight, not by typeface.** Figures use the sans-serif text face on both platforms. Geist Serif stays with titles and the wordmark.
5. **A negative amount starts with the minus sign (U+2212)**, which matches the plus sign in length and height. The hyphen is shorter. Only the display text changes: inputs, exports, the API and MCP keep the ASCII hyphen.
6. **A figure does not break across lines.** On the web, the `num` utility keeps it on one line. On the iPhone, the net lines and the balance bars have one line and scale down before they truncate.
7. **Amounts keep their exact decimals.** `money()` shows the decimal string that the server stores, with the currency symbol and thousands separators. It does not round or pad.
8. **One exception: a saved revision in the log.** The revision panel shows each field as the text that the log stores and compares (`src/shared/history.ts`), on several lines, so its amounts keep the hyphen and proportional digits.

## Where the rules live

- **Text:** `money()` in `src/client/components/money.ts` is the one formatter. The iPhone app calls the same function through `Ledger.js` (`Words.money`).
- **Web:** the `num` utility in `src/client/styles.css` sets `font-variant-numeric: tabular-nums lining-nums` and `white-space: nowrap`. Use it for every figure and every decimal input, and never `tabular-nums` directly. A component that receives a figure takes it in a prop named `amount`, `figure`, `paid` or `total`, and shows it in a `num` element.
- **iPhone:** `Font.sans(_:_:size:)` in `ios/AgentSplit/Styles.swift` is the one way to set text: a text style in a face of Geist Sans, at the style's size or another size, which scales with Dynamic Type as the style does. Each weight names its own face (`Geist`), because a weight modifier on a custom font may not find the static faces. `adoptGeistInUIKit()` sets the same faces on navigation titles and buttons, segmented pickers and the search field, with a size cap where the control has a fixed height. Alerts, dialogs, menus, the keyboard and Apple's sign-in button keep the system font. `figure(_:)` sets tabular digits, and its role sets the text style. Never call `monospacedDigit()` directly. A `Text` that shows `Words.money` text, and a text field for a decimal, has `.figure(...)`, and no `.font(...)` after it. A role's font carries the tabular digits itself, because a text field reads only the font.

| Role | iPhone text style, in Geist Sans | Use | Web equivalent |
| --- | --- | --- | --- |
| `hero` | Title at 30 pt, SemiBold | The balance on Home and in a group, the Stats total | `text-3xl`–`text-4xl font-semibold` totals; `text-2xl font-medium` Stats figures |
| `title` | Title 3, SemiBold | An entry's amount under its title | `text-xl font-semibold` form total |
| `field` | Title 3, SemiBold | An amount being typed | `text-xl font-semibold` amount input |
| `lead` | Headline (SemiBold) | The viewer's share in a row, a suggested payment, a net line | `text-base`–`text-lg font-semibold` |
| `inline` | The text style around it | Lists, columns, secondary lines | `num` with the surrounding size |

## Limits of the check

The test reads the source. On the web it follows a figure from a `money()` call to the element that shows it, through branches and template strings and through the props and variables named above, and it checks each numeric input (an `inputMode` of `decimal` or `numeric`, or one that the form's rules choose). On the iPhone it checks each `Text(...)` that contains `Words.money(...)` or a name in the same file that holds its text, and each text field with a numeric keyboard or the `.keypad(...)` modifier. An amount that reaches a view under another name, or from another file, is outside the check, so keep to these names.
