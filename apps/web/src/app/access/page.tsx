import { redirect } from "next/navigation";

/** Per-person rules and the access check moved into each person's panel in Administration → Users. */
export default function Access() {
  redirect("/access/users");
}
