
# Frontend Design & UX Engineering Standards

## 1. Design Philosophy
- Do not produce generic AI-generated UI.
- Every page must have a deliberate visual identity.
- Prioritize professional visual quality, usability and information hierarchy.
- Design for the actual application domain and target users.
- Never sacrifice usability for decoration.

## 2. Design System
- Establish global design tokens before implementing pages.
- Use consistent typography, font weights, colors, spacing, borders and radii.
- Reuse existing components instead of creating duplicate styles.
- No arbitrary font sizes, colors, margins or padding.
- All components must follow the same design language.

## 3. Layout
- Analyze the purpose and information hierarchy of each page first.
- Use available viewport space efficiently.
- Avoid unnecessary large blank areas.
- Avoid excessive nested cards and decorative containers.
- Align related elements consistently.
- Use appropriate content density for the application.
- Do not force every page into the same layout template.
- Whitespace must have a clear visual or functional purpose.

## 4. Visual Hierarchy
- Make primary information immediately identifiable.
- Establish clear heading, subheading and body text levels.
- Primary actions must be visually prominent.
- Secondary actions must not compete with primary actions.
- Use contrast, size, weight and positioning intentionally.

## 5. UX & Interaction
- Analyze primary user workflows before implementation.
- Minimize unnecessary clicks and navigation.
- Make frequent operations easy to access.
- Use appropriate controls for each interaction.
- Provide clear loading, success, error and empty states.
- Avoid hidden or ambiguous actions.
- Ensure forms, tables, filters and dialogs are convenient to use.

## 6. Responsive Design
- Check desktop, tablet and mobile layouts.
- Prevent overflow, clipping and overlapping.
- Maintain consistent visual hierarchy at every viewport.
- Do not use responsive design as a substitute for good layout design.

## 7. Mandatory Visual QA
- Start the development server.
- Open the actual application in a browser.
- Inspect screenshots, not just source code.
- Check every important page and interaction state.
- Identify inconsistent typography, colors, spacing,
  alignment, excessive whitespace and poor hierarchy.
- Test primary user workflows.
- Fix all significant issues and capture screenshots again.

## 8. Completion Criteria
A task is not complete simply because the code compiles.
It is complete only after:
- Design system consistency is verified.
- Layout and visual hierarchy are verified.
- Main user workflows are tested.
- Browser rendering is inspected.
- Significant visual and UX defects are fixed.

## 9. Design Review
Before finishing, act as an independent senior UI/UX designer.
Critically evaluate the result.
Do not approve your own work merely because it functions.
Report remaining issues and unresolved limitations.
