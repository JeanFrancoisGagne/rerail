import { removeLeftoverChildFolders } from "../engine/rr/rr-child-process.js";

const { removed, failed } = removeLeftoverChildFolders();
if (removed.length > 0) process.stdout.write(`removed ${removed.length} .rerail child folder(s) a stopped Rerail process left\n`);
for (const { folder, error } of failed) process.stdout.write(`could not remove ${folder}, which a stopped Rerail process left: ${error}\n`);
