import { FrameworkProvider } from "fumadocs-core/framework";
import { useStaticSearch } from "fumadocs-core/search/client";
import {
  SearchDialog,
  SearchDialogClose,
  SearchDialogContent,
  SearchDialogHeader,
  SearchDialogIcon,
  SearchDialogInput,
  SearchDialogList,
  SearchDialogOverlay,
  type SharedProps,
} from "fumadocs-ui/components/dialog/search";
import { RootProvider } from "fumadocs-ui/provider/base";
import type { ReactNode } from "react";
import { sitePath } from "../lib/site.ts";

function DocsSearch(props: SharedProps) {
  const search = useStaticSearch({ from: sitePath("/search.json") });
  return (
    <SearchDialog {...props} {...search}>
      <SearchDialogOverlay />
      <SearchDialogContent>
        <SearchDialogHeader>
          <SearchDialogIcon />
          <SearchDialogInput />
          <SearchDialogClose />
        </SearchDialogHeader>
        <SearchDialogList />
      </SearchDialogContent>
    </SearchDialog>
  );
}

export function Providers({
  children,
  pathname,
}: {
  children: ReactNode;
  pathname: string;
}) {
  return (
    <FrameworkProvider
      usePathname={() => pathname}
      useParams={() => ({})}
      useRouter={() => ({
        push: (url) => {
          window.location.href = url;
        },
        refresh: () => window.location.reload(),
      })}
    >
      <RootProvider search={{ SearchDialog: DocsSearch }}>
        {children}
      </RootProvider>
    </FrameworkProvider>
  );
}
