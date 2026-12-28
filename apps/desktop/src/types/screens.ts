// The canonical list of top-level screens the app shell can navigate to.
// Imported by App.tsx (renderScreen switch) and InspectorRail.tsx (button
// routing). Update both sites when adding a new screen.

export type ScreenName =
  | 'repl'
  | 'sessions'
  | 'attempts'
  | 'models'
  | 'plugins'
  | 'skills'
  | 'permissions'
  | 'mcp'
  | 'settings'
  | 'desktop'
  | 'usage'
  | 'about';
