import { defineModule } from "./types";

export default defineModule({
  key: "users",
  title: "Users",
  done: false,
  cases: [
    { id: "USERS-001", title: "Admin creates a user with a role; bulk import" },
    { id: "USERS-002", title: "Edit role, department, designation; disable and remove (personal data forgotten)" },
    { id: "USERS-003", title: "Invite, password reset and sign-in links (stand-in email)" },
    { id: "USERS-004", title: "Set a password for a user; a user can't change their own sign-in from the admin screens" },
    { id: "USERS-005", title: "Departments: create and delete" },
    { id: "USERS-006", title: "Wings a user can reach; kept data shown" },
    { id: "USERS-007", title: "Service accounts: create (from Users), edit, keys, wings, delete" },
    { id: "USERS-008", title: "Admin vault: list people, set and delete a person's values (never shown back)" },
    { id: "USERS-009", title: "An org admin can't reach another organization's accounts" },
  ],
});
