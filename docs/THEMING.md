# Theming and white-labeling

The Studio can carry your brand instead of Zelto's: a product name, a logo, a favicon and an accent colour. Every setting is optional, and what isn't set keeps Zelto's default.

## Where to set it

- **Organization → Theme** (instance owners and admins): the whole install, including the sign-in page.
- **Settings → Appearance** in a project (anyone with "Manage settings"): that project only. Values left empty fall back to the install's theme.

Changes show across the Studio as you edit, before you save, so you can check them in light and dark mode with the theme switch in the account menu. **Reset to defaults** clears the theme (the project's, or the install's) and deletes its images.

## Settings

| Setting       | Where it shows                                                                                           |
| ------------- | -------------------------------------------------------------------------------------------------------- |
| Product name  | Replaces "Zelto" in the sidebar header, on the sign-in page and in the browser tab (up to 40 characters) |
| Accent colour | Buttons, links, focus rings, selection and highlights                                                    |
| Logo          | The sidebar header and the sign-in page, at 32–36 px; square images work best                            |
| Favicon       | The browser tab                                                                                          |

Logos and favicons are PNG, JPEG, WebP, GIF or SVG (favicons also ICO), up to 1 MB. They're stored in the deployment's file storage and shown as images only: SVGs come from a route of the deployment (`/branding/…`) whose headers keep them from running as a page. Each is a fresh upload: a file that an asset or another theme already uses is refused.

## Accent colours and contrast

You pick one colour. The Studio makes the light and dark mode accents from it, keeping its hue and changing its lightness only as far as needed for WCAG AA contrast (4.5:1): the accent against the page, so links stay readable, and the button text on it. The preview shows both accents with their contrast ratio, and "adjusted" when the colour was changed. A light yellow, for example, becomes a darker gold in light mode and stays bright in dark mode.

## No flash on load

The last theme applied is kept in the browser and set before the page first paints, per install and per project, so a white-labeled Studio doesn't flash Zelto's colours on reload. It catches up with any change made elsewhere as soon as the Studio connects.

## Visibility

The install's theme is public, because the sign-in page shows it to people who aren't signed in yet. A project's theme is only read by its members.
