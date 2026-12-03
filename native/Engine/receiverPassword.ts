import { readSync } from 'node:fs'

// Read only the bootstrap line. Later commands belong to the receiver's readline interface.
export function readReceiverPassword(fd = 0): string {
 const line = Buffer.alloc(1025)
 for (let offset = 0; offset < line.length; offset++) {
  if (readSync(fd, line, offset, 1, null) === 0) break
  if (line[offset] !== 10) continue
  try {
   const password: unknown = JSON.parse(line.toString('utf8', 0, offset))
   if (typeof password === 'string' && !password.includes('\0')) return password
  } catch {
   // JSON errors can quote the password. Report the same fixed error for all invalid input.
  }
  break
 }
 throw new Error('Wi-Fi密码传输失败')
}
