/**
 * The app's design system: palettes, type, and component defaults for both colour
 * schemes. Surfaces and borders are `--app-*` tokens (see app.css) so light and dark
 * stay one system; Mantine's own body/text/border variables are pointed at them here.
 */
import {
  ActionIcon,
  Alert,
  Badge,
  Button,
  Card,
  Combobox,
  Drawer,
  Input,
  InputWrapper,
  Menu,
  Modal,
  Paper,
  Popover,
  Progress,
  SegmentedControl,
  Table,
  Tabs,
  Tooltip,
  createTheme,
  type CSSVariablesResolver,
  type MantineColorsTuple,
} from '@mantine/core';

/** Signal blue, the primary action colour in both schemes. */
const brand: MantineColorsTuple = [
  '#eaf2ff',
  '#d4e3ff',
  '#a8c6ff',
  '#78a6fd',
  '#4f8afa',
  '#3b7cf6',
  '#2b6ae6',
  '#2158c9',
  '#1b49a6',
  '#143983',
];

/** Navy greys for the dark scheme: text (0–2), borders (3–5), surfaces (6–9). */
const dark: MantineColorsTuple = [
  '#e6ebf5',
  '#c4cce0',
  '#8e9ab8',
  '#66728f',
  '#33416a',
  '#263252',
  '#18223f',
  '#141d36',
  '#0f172c',
  '#0a1020',
];

export const theme = createTheme({
  primaryColor: 'brand',
  primaryShade: { light: 6, dark: 5 },
  colors: { brand, dark },
  white: '#ffffff',
  black: '#0f1b35',
  autoContrast: true,
  cursorType: 'pointer',
  fontFamily:
    "'Inter Variable', Inter, 'Segoe UI', system-ui, -apple-system, 'Helvetica Neue', Arial, sans-serif",
  fontFamilyMonospace:
    "'JetBrains Mono Variable', 'JetBrains Mono', ui-monospace, 'Cascadia Code', Consolas, monospace",
  headings: {
    fontFamily: "Poppins, 'Inter Variable', 'Segoe UI', system-ui, sans-serif",
    fontWeight: '700',
    sizes: {
      h1: { fontSize: '1.875rem', lineHeight: '1.25' },
      h2: { fontSize: '1.5rem', lineHeight: '1.3' },
      h3: { fontSize: '1.25rem', lineHeight: '1.35' },
      h4: { fontSize: '1.0625rem', lineHeight: '1.4' },
      h5: { fontSize: '0.9375rem', lineHeight: '1.45' },
      h6: { fontSize: '0.8125rem', lineHeight: '1.5' },
    },
  },
  defaultRadius: 'md',
  radius: { xs: '4px', sm: '6px', md: '9px', lg: '14px', xl: '20px' },
  shadows: {
    xs: '0 1px 2px rgb(var(--app-shadow-rgb) / 0.06)',
    sm: '0 1px 2px rgb(var(--app-shadow-rgb) / 0.06), 0 2px 8px -2px rgb(var(--app-shadow-rgb) / 0.08)',
    md: '0 2px 4px rgb(var(--app-shadow-rgb) / 0.06), 0 8px 24px -6px rgb(var(--app-shadow-rgb) / 0.14)',
    lg: '0 4px 8px rgb(var(--app-shadow-rgb) / 0.08), 0 16px 40px -8px rgb(var(--app-shadow-rgb) / 0.2)',
    xl: '0 8px 16px rgb(var(--app-shadow-rgb) / 0.1), 0 28px 64px -12px rgb(var(--app-shadow-rgb) / 0.28)',
  },
  components: {
    Card: Card.extend({
      defaultProps: { radius: 'lg', padding: 'lg' },
      classNames: { root: 'app-card' },
    }),
    Paper: Paper.extend({
      defaultProps: { radius: 'lg' },
      classNames: { root: 'app-paper' },
    }),
    Table: Table.extend({
      defaultProps: { verticalSpacing: 'sm', horizontalSpacing: 'md', highlightOnHover: true },
      classNames: { table: 'app-table', th: 'app-th', td: 'app-td', thead: 'app-thead' },
    }),
    Tabs: Tabs.extend({
      classNames: { list: 'app-tabs-list', tab: 'app-tab' },
    }),
    Badge: Badge.extend({
      defaultProps: { radius: 'xl', variant: 'light' },
      classNames: { root: 'app-badge' },
    }),
    Button: Button.extend({
      defaultProps: { radius: 'md' },
      classNames: { root: 'app-button' },
    }),
    ActionIcon: ActionIcon.extend({
      defaultProps: { radius: 'md' },
      classNames: { root: 'app-action-icon' },
    }),
    Input: Input.extend({
      classNames: { input: 'app-input' },
    }),
    InputWrapper: InputWrapper.extend({
      classNames: { label: 'app-input-label' },
    }),
    SegmentedControl: SegmentedControl.extend({
      defaultProps: { radius: 'md' },
      classNames: { root: 'app-segmented', indicator: 'app-segmented-indicator' },
    }),
    Modal: Modal.extend({
      defaultProps: {
        radius: 'lg',
        overlayProps: { backgroundOpacity: 0.45, blur: 4 },
        transitionProps: { transition: 'pop', duration: 160 },
      },
      classNames: { content: 'app-overlay-surface', header: 'app-overlay-header' },
    }),
    Drawer: Drawer.extend({
      defaultProps: { overlayProps: { backgroundOpacity: 0.45, blur: 4 } },
      classNames: { content: 'app-overlay-surface', header: 'app-overlay-header' },
    }),
    Menu: Menu.extend({
      defaultProps: { radius: 'md', shadow: 'lg' },
      classNames: { dropdown: 'app-dropdown', item: 'app-menu-item' },
    }),
    Popover: Popover.extend({
      defaultProps: { radius: 'md', shadow: 'lg' },
      classNames: { dropdown: 'app-dropdown' },
    }),
    Combobox: Combobox.extend({
      defaultProps: { radius: 'md', shadow: 'lg' },
      classNames: { dropdown: 'app-dropdown', option: 'app-option' },
    }),
    Tooltip: Tooltip.extend({
      defaultProps: { radius: 'sm', openDelay: 250 },
      classNames: { tooltip: 'app-tooltip' },
    }),
    Alert: Alert.extend({
      defaultProps: { radius: 'md' },
      classNames: { root: 'app-alert' },
    }),
    Progress: Progress.extend({
      defaultProps: { radius: 'xl' },
      classNames: { root: 'app-progress' },
    }),
  },
});

/** Points Mantine's scheme variables at the app tokens. */
export const cssVariablesResolver: CSSVariablesResolver = () => ({
  variables: {},
  light: {
    '--mantine-color-body': 'var(--app-bg)',
    '--mantine-color-text': 'var(--app-ink)',
    '--mantine-color-dimmed': 'var(--app-ink-2)',
    '--mantine-color-default': 'var(--app-surface)',
    '--mantine-color-default-hover': 'var(--app-surface-3)',
    '--mantine-color-default-border': 'var(--app-border)',
    '--mantine-color-placeholder': 'var(--app-ink-3)',
  },
  dark: {
    '--mantine-color-body': 'var(--app-bg)',
    '--mantine-color-text': 'var(--app-ink)',
    '--mantine-color-dimmed': 'var(--app-ink-2)',
    '--mantine-color-default': 'var(--app-surface-2)',
    '--mantine-color-default-hover': 'var(--app-surface-3)',
    '--mantine-color-default-border': 'var(--app-border)',
    '--mantine-color-placeholder': 'var(--app-ink-3)',
  },
});
