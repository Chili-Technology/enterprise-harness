---
name: accessibility
description: Accessibility checklist for user interfaces, based on WCAG 2.2. Use when building or reviewing pages, forms, dialogs, navigation or media.
---

# Accessibility

Aim for WCAG 2.2 level AA. Each step lists what must be true; check it with a keyboard, a screen reader and an automated scan.

## Step 1: Start from semantic HTML
- Use the element that matches the job: `button`, `a`, `nav`, `main`, `label`, headings in order, lists for lists.
- Add ARIA only where no native element does the job.

## Step 2: Define Perceivable Attributes
- Every meaningful image has a text alternative; decorative images have an empty one.
- Text contrast is at least 4.5:1 (3:1 for large text and for UI parts and icons).
- Information is not carried by colour alone. Video has captions; audio has a transcript.
- Content reflows at 320px wide and at 200% zoom without losing content.

## Step 3: Implement Operable Controls
- Everything works with the keyboard alone, in a logical order, with no keyboard trap.
- Keyboard focus is always visible and never hidden behind other content.
- Click and tap targets are at least 24 by 24 CSS pixels.
- A way to skip repeated blocks exists. Nothing flashes more than three times a second.

## Step 4: Ensure Understandable Logic
- The page language is set. Labels and instructions are visible, not only placeholders.
- Errors name the field and say how to fix it; a form that failed keeps what the person typed.
- Navigation and repeated components behave the same on every page.
- Do not ask for the same information twice in one process.

## Step 5: Test
- Tab through the whole page. Use a screen reader on the main journeys. Run an automated scan in CI.
- Automated scans find only part of the problems; the keyboard and screen reader passes find the rest.

## Best Practices Checklist
- [ ] Headings, landmarks and labels make sense with styles off.
- [ ] Contrast, focus and target size meet the numbers above.
- [ ] Every control works by keyboard; dialogs trap focus and return it on close.
- [ ] Errors, status changes and loading are announced to assistive technology.
- [ ] Motion can be reduced (`prefers-reduced-motion`).

## Anti-Patterns to Avoid
- `div` or `span` with a click handler instead of a `button`.
- Removing the focus outline without a replacement.
- Placeholder text as the only label.
- Colour as the only signal for errors or state.
- Auto-playing media with no way to stop it.
