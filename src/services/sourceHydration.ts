import {hydrateSourceTitleBindings} from './trackMetadataCommands'

export function hydrateSources(epoch: number, selection: {trackIds?: string[]; titleIds?: string[]} = {}) {
  return hydrateSourceTitleBindings(epoch, selection)
}
