// Ends a process group when the DeepCode that started it is gone, even if it was
// killed. For `sh`, started as the leader of its group with a pipe at descriptor 3.

/**
 * A process that waits for the other end of descriptor 3 to close, and then ends
 * the group (`kill 0`). It is not a child of the shell, which would otherwise
 * list it among its jobs. The shell itself goes on without the descriptor.
 */
export const WATCH_PARENT =
  '( (read -r _ <&3; trap "" TERM; kill 0; sleep 1; kill -9 0) >/dev/null 2>&1 & ); exec 3<&-';
