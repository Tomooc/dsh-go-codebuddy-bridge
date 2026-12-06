#!/bin/sh
# Install the dsh-go CodeBuddy bridge plugin into the current harness home.
set -e

HERE=$(cd "$(dirname "$0")" && pwd)
DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
TARGET="$DSH_HOME/dsh-go/plugins/dsh-go-codebuddy-bridge"

mkdir -p "$(dirname "$TARGET")"
if [ -e "$TARGET" ]; then
  echo "已存在 $TARGET，先备份为 $TARGET.bak"
  rm -rf "$TARGET.bak"
  mv "$TARGET" "$TARGET.bak"
fi
cp -r "$HERE/plugin" "$TARGET"
echo "插件已复制到 $TARGET"

if command -v dsh >/dev/null 2>&1; then
  dsh plugin --profile web add "$TARGET"
else
  echo "没有找到 dsh 命令，请在 dsh-go 的终端里执行："
  echo "  dsh plugin --profile web add \"$TARGET\""
fi
