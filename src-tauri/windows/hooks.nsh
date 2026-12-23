!macro NSIS_HOOK_PREFINISHPAGE
  ; Leave the "Create desktop shortcut" checkbox unchecked by default on the finish page
  !define MUI_FINISHPAGE_SHOWREADME_NOTCHECKED
!macroend
