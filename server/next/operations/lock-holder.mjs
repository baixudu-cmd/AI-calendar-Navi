// flock子进程只持有宿主独占锁；父进程退出后标准输入关闭，内核随即释放锁。
process.stdout.write('LOCKED\n');
process.stdin.resume();
process.stdin.once('end', () => process.exit(0));
