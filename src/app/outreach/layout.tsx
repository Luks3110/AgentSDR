import { RequiresPlatform } from "@/components/settings/RequiresPlatform";

export const dynamic = "force-dynamic";

export default function OutreachLayout({ children }: { children: React.ReactNode }) {
  return (
    <RequiresPlatform platform="google" alternative="hostinger" className="h-full overflow-auto bg-bg-white-0 px-4 py-5 sm:px-6 sm:py-6 lg:px-8">
      {children}
    </RequiresPlatform>
  );
}
