declare namespace App {
	interface Locals {
		/** The Access identity (email) of the signed-in maintainer. */
		identity: string;
		/** Their GitHub login, when it could be resolved. */
		githubLogin: string | null;
	}
}
