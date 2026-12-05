import { RouterProvider } from "react-router";
import { router } from "@/app/router";
import { Providers } from "@/app/providers";
import { ShortcutNotice } from "@/components/ShortcutNotice";

export default function App() {
  return (
    <Providers>
      <RouterProvider router={router} />
      <ShortcutNotice />
    </Providers>
  );
}
