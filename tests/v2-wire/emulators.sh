#!/usr/bin/env bash
# Starts the v2 wiring emulators (ports 9900-9999). Private TMP; Android Studio JBR.
cd /d/projects/Personal_projects/open-excalidraw
export JAVA_HOME="C:/Program Files/Android/Android Studio/jbr"
export PATH="/c/Program Files/Android/Android Studio/jbr/bin:$PATH"
unset JAVA_TOOL_OPTIONS
export TMP='D:\projects\Personal_projects\open-excalidraw\.system_generated\tmp-wire'
export TEMP="$TMP"
exec pnpm exec firebase emulators:start --config v2.firebase.json --project demo-image-persistence --only auth,firestore,database,storage,functions
