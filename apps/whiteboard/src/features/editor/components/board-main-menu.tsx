import { MainMenu } from '@excalidraw/excalidraw'

/** Excalidraw main menu customised from stock: our own "Open file", no LoadScene/theme/socials. */
export function BoardMainMenu({ canEdit, onOpenFile }: { canEdit: boolean; onOpenFile: () => void }) {
  return (
    <MainMenu>
      {canEdit && <MainMenu.Item onSelect={onOpenFile}>Open file</MainMenu.Item>}
      {canEdit && <MainMenu.DefaultItems.SaveToActiveFile />}
      <MainMenu.DefaultItems.Export />
      <MainMenu.DefaultItems.SaveAsImage />
      <MainMenu.DefaultItems.SearchMenu />
      <MainMenu.DefaultItems.Help />
      {canEdit && <MainMenu.DefaultItems.ClearCanvas />}
      {canEdit && <MainMenu.Separator />}
      {canEdit && <MainMenu.DefaultItems.ChangeCanvasBackground />}
    </MainMenu>
  )
}
