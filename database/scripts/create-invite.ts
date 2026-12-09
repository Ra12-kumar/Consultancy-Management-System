// Invitation codes are turned off: this application has a single administrator and no new admin accounts are
// created (sign-up, "Invite an administrator" and invitation codes are all refused by the server).
console.error('Invitation codes are turned off: this application has a single administrator.');
process.exitCode = 1;
