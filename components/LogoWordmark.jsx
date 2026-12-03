import Link from "next/link";
import LogoEmstudio, { NameEmstudio } from "@/components/LogoEmstudio";
import { cn } from "@/lib/utils";

// This server's wordmark is EMStudio's (FORK.md): its 28px mark and its name at 18px, as EMStudio's app shows them. The
// mark sits 2px further left than upstream's 24px plane, so its middle stays where the folded sidebar centers it.
// Upstream's canFly (the public header's plane flying on hover) has no plane to fly here.
export default function LogoWordmark({ href, className, children }) {
	const Wordmark = href ? Link : "span";

	return (
		<Wordmark href={href} className={cn("flex items-center gap-2", className)}>
			<LogoEmstudio className="-ml-0.5" />
			<span className="flex text-[18px]">
				<NameEmstudio />
			</span>
			{children}
		</Wordmark>
	);
}
